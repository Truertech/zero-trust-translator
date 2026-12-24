/**
 * The service worker's branch finance requests (RestoreMemberEngagement
 * #4407, ADR 0252). `background.ts` owns the vault and the lock; this file
 * owns the finance windows and the branch file keys, and reaches the vault
 * only through `FinanceDeps`.
 *
 * The page asks by `window.postMessage` and the content script relays (the
 * same path as `zt:encryptForSend`):
 * - `zt:enterDonor` opens `donor.html` (board Z4). Save adds a donor to the
 *   list under a new code such as `D-4M8QX`, and the page gets the code only.
 * - `zt:pickDonor` opens `donor.html` with the donors of the list. The admin
 *   picks one, and the page gets that donor's existing code only.
 * - `zt:encryptFinanceFiles` opens `encrypt.html` (board F2). The window
 *   picks the files itself, so the page never holds the plain bytes. Each
 *   file is encrypted to the branch file key, and the page gets the
 *   ciphertext and a file code. A branch with no key yet gets a new key, and
 *   the answer carries its id and fingerprint for the page to register. A
 *   branch whose key this computer does not hold shows board F6.
 * - `zt:openFinanceFile` decrypts one file and opens `saved.html`, which
 *   saves it to Downloads at once and shows board F4.
 * - `zt:startFinanceBulkExport` opens `export.html` (board F8). After the
 *   admin picks a folder, the page sends each file and each CSV, one at a
 *   time; this decrypts each one (or fills the donor names into a CSV) and
 *   hands it to the window through its port, and the window writes it into
 *   the folder. `zt:finishFinanceBulkExport` shows board F9.
 *
 * The Translator makes no network call: every byte comes from the page.
 */
import { fillDonorNames, previewFill, type FillField, FILL_FIELDS } from './fill-names';
import {
  FinanceFileError,
  KeyFileFormatError,
  decryptFinanceFile,
  encryptFinanceFile,
  makeFileKey,
  makeKeyFile,
  mergeFinanceData,
  newDonorCode,
  newFileCode,
  openKeyFile,
  parseKeyFile,
  safeFileName,
  type FileKeyRecord,
  type FileKeyView,
  type FinanceData,
} from './finance-crypto';
import {
  DEFAULT_FINANCE_MAX_BYTES,
  EXPORT_PORT_PREFIX,
  MAX_FINANCE_OPERATION_LENGTH,
  type EncryptFinanceFilesResult,
  type DonorChoice,
  type EnterDonorResult,
  type ErrorCode,
  type ExportPortMessage,
  type FileKeyInfo,
  type FinanceFileCiphertext,
  type FinanceRequestView,
  type FinanceSavedResult,
  type PickDonorResult,
  type Request,
  type Settings,
  type StartFinanceBulkExportResult,
  type WindowFile,
} from './messages';
import { emptyPerson, splitName, usernameKey, type PersonRecord } from './types';
import { WrongSecretError, fromBase64, openFinance, sealFinance, toBase64, type Bytes, type Vault } from './vault';

type RequestOf<T extends Request['type']> = Extract<Request, { type: T }>;

interface Port {
  name: string;
  onMessage: { addListener(fn: (message: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
  postMessage?(message: unknown): void;
}

interface WindowsApi {
  create(createData: { url: string; type: 'popup'; width: number; height: number }): Promise<{ id?: number }>;
  remove(windowId: number): Promise<void>;
  update(windowId: number, updateInfo: { focused: true; state: 'normal' }): Promise<unknown>;
}

export interface FinanceDeps {
  getURL(path: string): string;
  windows: WindowsApi;
  now(): number;
  serialize<T>(run: () => Promise<T>): Promise<T>;
  /** The vault and the data key, or null when the list is locked or not set up. */
  openUnlocked(): Promise<{ vault: Vault; rawDataKey: Bytes } | null>;
  requireUnlocked(): Promise<{ vault: Vault; rawDataKey: Bytes }>;
  requireRecentCheck(): Promise<{ vault: Vault; rawDataKey: Bytes }>;
  people(rawDataKey: Bytes, vault: Vault): Promise<PersonRecord[]>;
  writePeople(rawDataKey: Bytes, vault: Vault, people: PersonRecord[]): Promise<void>;
  readVault(): Promise<Vault | undefined>;
  writeVault(next: Vault): Promise<void>;
  broadcast(): Promise<void>;
  settings(): Promise<Settings>;
  fail(code: ErrorCode, message?: string): Error;
}

export const ENCRYPT_WINDOW = { width: 400, height: 640 };
export const DONOR_WINDOW = { width: 380, height: 600 };
export const SAVED_WINDOW = { width: 380, height: 160 };

const MAX_BRANCH_NAME_LENGTH = 80;
const MAX_EXPORT_LABEL_LENGTH = 120;
const MAX_DONOR_FIELD_LENGTH = 300;
/** The action the page names for the donor windows' subtitle, when it names none. */
const DEFAULT_DONOR_OPERATION = 'Record donation';

export interface FinanceHandlers {
  /** A request the content script relays from the page, or null when `request` is not one. */
  fromPage(request: Request): Promise<unknown> | null;
  /** A request only an extension page sends, or null when `request` is not one. */
  fromExtension(request: Request): Promise<unknown> | null;
  onPort(port: Port): boolean;
  onWindowRemoved(windowId: number): void;
  /** The finance data for `exportBackup`, and the merge for `importBackup`. */
  financeOf(rawDataKey: Bytes, vault: Vault): Promise<FinanceData>;
  mergeFinance(rawDataKey: Bytes, incoming: FinanceData): Promise<void>;
  /** File code (lower case) to real name, for the content script's markers. */
  fileNames(rawDataKey: Bytes, vault: Vault): Promise<Record<string, string>>;
}

interface DonorEntry {
  kind: 'donor';
  origin: string;
  operation: string;
  windowId: number | undefined;
  resolve(value: EnterDonorResult): void;
}

interface PickDonorEntry {
  kind: 'pickDonor';
  origin: string;
  operation: string;
  windowId: number | undefined;
  resolve(value: PickDonorResult): void;
}

interface EncryptEntry {
  kind: 'encrypt';
  origin: string;
  operation: string;
  branchName: string;
  branchKey: FileKeyView | null;
  maxBytes: number;
  windowId: number | undefined;
  resolve(value: EncryptFinanceFilesResult): void;
}

interface SavedEntry {
  kind: 'saved';
  file: { name: string; type: string; data: string };
  windowId: number | undefined;
  resolve(value: FinanceSavedResult): void;
}

interface ExportSession {
  requestId: string;
  view: Extract<FinanceRequestView, { kind: 'export' }>;
  windowId: number | undefined;
  port: Port | null;
  ready: boolean;
  fill: boolean;
  fileCount: number;
  csvCount: number;
  resolveStart: ((value: StartFinanceBulkExportResult) => void) | null;
  acks: Map<string, { resolve(): void; reject(error: Error): void }>;
}

/** A donor or encrypt window: one at a time. */
type StepEntry = DonorEntry | PickDonorEntry | EncryptEntry;

type WindowEntry = StepEntry | SavedEntry;

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function keyView(value: unknown): FileKeyView | null | undefined {
  if (value === null || value === undefined) return null;
  const key = value as Partial<FileKeyView>;
  if (typeof key.keyId !== 'string' || key.keyId.trim() === '' || typeof key.fingerprint !== 'string' || key.fingerprint.trim() === '') return undefined;
  return { keyId: key.keyId.trim(), fingerprint: key.fingerprint.trim() };
}

function utf8Base64(value: string): string {
  return toBase64(new TextEncoder().encode(value) as Bytes);
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function createFinance(deps: FinanceDeps): FinanceHandlers {
  /** Every open window. At most one is a donor or encrypt window (`showStep`); the saved windows have no limit. */
  const pending = new Map<string, WindowEntry>();
  /** The export has its own slot. */
  let exportSession: ExportSession | null = null;

  async function financeOf(rawDataKey: Bytes, vault: Vault): Promise<FinanceData> {
    return openFinance(rawDataKey, vault.finance);
  }

  async function writeFinance(rawDataKey: Bytes, data: FinanceData): Promise<void> {
    const latest = await deps.readVault();
    if (!latest) throw deps.fail('setup-needed');
    await deps.writeVault({ ...latest, finance: await sealFinance(rawDataKey, data) });
    await deps.broadcast();
  }

  async function infoOf(key: FileKeyRecord): Promise<FileKeyInfo> {
    const { lastBackupAt } = await deps.settings();
    return {
      keyId: key.keyId,
      fingerprint: key.fingerprint,
      branchName: key.branchName,
      addedAt: key.addedAt,
      inBackup: lastBackupAt !== null && key.addedAt <= lastBackupAt,
    };
  }

  function closeWindow(windowId: number | undefined): void {
    if (windowId !== undefined) void deps.windows.remove(windowId).catch(() => undefined);
  }

  /** Brings a window to the front, also when the admin minimised it. */
  function focusWindow(windowId: number | undefined): void {
    if (windowId !== undefined) void deps.windows.update(windowId, { focused: true, state: 'normal' }).catch(() => undefined);
  }

  /**
   * Opens a window for `entry` and records its id. A window that cannot open settles the entry as denied.
   * A window whose request ended before its id arrived (`showStep` replaced it) closes as soon as the id arrives.
   */
  function openWindow(requestId: string, page: string, size: { width: number; height: number }, entry: WindowEntry, onFail: () => void): void {
    pending.set(requestId, entry);
    deps.windows
      .create({ url: deps.getURL(`${page}?requestId=${requestId}`), type: 'popup', ...size })
      .then((win) => {
        const current = pending.get(requestId);
        if (current) current.windowId = win.id;
        else closeWindow(win.id);
      })
      .catch(() => {
        pending.delete(requestId);
        onFail();
      });
  }

  function endWindow(requestId: string): WindowEntry | undefined {
    const entry = pending.get(requestId);
    pending.delete(requestId);
    return entry;
  }

  /** True when `next` asks for the step the open window shows: the same request type, page origin and details. */
  function sameStep(open: StepEntry, next: StepEntry): boolean {
    if (open.kind !== next.kind || open.origin !== next.origin || open.operation !== next.operation) return false;
    if (open.kind !== 'encrypt' || next.kind !== 'encrypt') return true;
    return (
      open.branchName === next.branchName &&
      open.maxBytes === next.maxBytes &&
      open.branchKey?.keyId === next.branchKey?.keyId &&
      open.branchKey?.fingerprint === next.branchKey?.fingerprint
    );
  }

  /**
   * Shows the donor or encrypt window for a new request (#4464). The caller checks the lock first.
   * - The open window shows the same step: it comes to the front and now answers the new request. The older request is refused as denied.
   * - The open window shows another step: it closes, the older request is refused as denied, and the new window opens.
   * The slot is taken in one synchronous step, so two requests that arrive together leave one window.
   */
  function showStep(entry: StepEntry, page: string, size: { width: number; height: number }): void {
    let open: [string, StepEntry] | undefined;
    for (const [id, current] of pending) if (current.kind !== 'saved') open = [id, current];
    if (open && sameStep(open[1], entry)) {
      const current = open[1];
      const older = current.resolve;
      Object.assign(current, { resolve: entry.resolve });
      older({ refused: 'denied' });
      focusWindow(current.windowId);
      return;
    }
    if (open) {
      endWindow(open[0]);
      closeWindow(open[1].windowId);
      open[1].resolve({ refused: 'denied' });
    }
    openWindow(crypto.randomUUID(), page, size, entry, () => entry.resolve({ refused: 'denied' }));
  }

  // ---------------------------------------------------------------- donor (board Z4)

  /** The action line of a donor window: the page's own words, or "Record donation". */
  function donorOperation(value: unknown): string {
    if (value === undefined || value === null) return DEFAULT_DONOR_OPERATION;
    const operation = text(value, MAX_FINANCE_OPERATION_LENGTH);
    if (operation === null) throw deps.fail('invalid');
    return operation || DEFAULT_DONOR_OPERATION;
  }

  async function enterDonor(request: RequestOf<'zt:enterDonor'>): Promise<EnterDonorResult> {
    const operation = donorOperation(request.operation);
    if (!(await deps.openUnlocked())) return { refused: 'locked' };
    return new Promise<EnterDonorResult>((resolve) => {
      showStep({ kind: 'donor', origin: String(request.origin ?? ''), operation, windowId: undefined, resolve }, 'donor.html', DONOR_WINDOW);
    });
  }

  async function resolveDonor(request: RequestOf<'zt:resolveDonor'>): Promise<object> {
    const requestId = String(request.requestId ?? '');
    const entry = pending.get(requestId);
    if (!entry || entry.kind !== 'donor') throw deps.fail('not-found');
    if (request.decision !== 'save') {
      endWindow(requestId);
      closeWindow(entry.windowId);
      entry.resolve({ refused: 'denied' });
      return {};
    }
    const name = text(request.name, MAX_DONOR_FIELD_LENGTH);
    const address = text(request.address ?? '', MAX_DONOR_FIELD_LENGTH);
    const electoralNumber = text(request.electoralNumber ?? '', MAX_DONOR_FIELD_LENGTH);
    if (!name) throw deps.fail('invalid', 'Type the donor’s full name.');
    if (address === null || electoralNumber === null) throw deps.fail('invalid');
    const code = await deps.serialize(async () => {
      const { vault, rawDataKey } = await deps.requireUnlocked();
      const list = await deps.people(rawDataKey, vault);
      const taken = new Set(list.map((p) => usernameKey(p.username)));
      let next = newDonorCode();
      while (taken.has(usernameKey(next))) next = newDonorCode();
      const donor: PersonRecord = { ...emptyPerson(next), code: next, name, address, kind: 'donor', electoralNumber, ...splitName(name) };
      await deps.writePeople(rawDataKey, vault, [...list, donor]);
      return next;
    });
    endWindow(requestId);
    closeWindow(entry.windowId);
    entry.resolve({ code });
    return { code };
  }

  // ---------------------------------------------------------------- pick a saved donor

  /**
   * `zt:pickDonor`: the same shape as `zt:enterDonor`. The window lists the
   * donors of the list; the page gets the picked donor's existing code only.
   */
  async function pickDonor(request: RequestOf<'zt:pickDonor'>): Promise<PickDonorResult> {
    const operation = donorOperation(request.operation);
    if (!(await deps.openUnlocked())) return { refused: 'locked' };
    return new Promise<PickDonorResult>((resolve) => {
      showStep({ kind: 'pickDonor', origin: String(request.origin ?? ''), operation, windowId: undefined, resolve }, 'donor.html', DONOR_WINDOW);
    });
  }

  /** The donors of the list, by name. */
  async function donorChoices(): Promise<DonorChoice[]> {
    const { vault, rawDataKey } = await deps.requireUnlocked();
    return (await deps.people(rawDataKey, vault))
      .filter((p) => p.kind === 'donor')
      .map((p) => ({ code: p.username, name: p.name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en-GB', { sensitivity: 'base' }));
  }

  async function resolvePickDonor(request: RequestOf<'zt:resolvePickDonor'>): Promise<object> {
    const requestId = String(request.requestId ?? '');
    const entry = pending.get(requestId);
    if (!entry || entry.kind !== 'pickDonor') throw deps.fail('not-found');
    if (request.decision !== 'pick') {
      endWindow(requestId);
      closeWindow(entry.windowId);
      entry.resolve({ refused: 'denied' });
      return {};
    }
    const wanted = usernameKey(String(request.code ?? ''));
    const donor = (await donorChoices()).find((d) => usernameKey(d.code) === wanted);
    if (!wanted || !donor) throw deps.fail('invalid', 'That donor is not in your list. Choose another donor.');
    endWindow(requestId);
    closeWindow(entry.windowId);
    entry.resolve({ code: donor.code });
    return { code: donor.code };
  }

  // ---------------------------------------------------------------- encrypt (boards F2, F5, F6)

  async function encryptFinanceFiles(request: RequestOf<'zt:encryptFinanceFiles'>): Promise<EncryptFinanceFilesResult> {
    const operation = text(request.operation, MAX_FINANCE_OPERATION_LENGTH);
    const branchName = text(request.branchName ?? '', MAX_BRANCH_NAME_LENGTH);
    const branchKey = keyView(request.branchKey);
    if (!operation || branchName === null || branchKey === undefined) throw deps.fail('invalid');
    const maxBytes = typeof request.maxBytes === 'number' && request.maxBytes > 0 ? request.maxBytes : DEFAULT_FINANCE_MAX_BYTES;
    if (!(await deps.openUnlocked())) return { refused: 'locked' };
    return new Promise<EncryptFinanceFilesResult>((resolve) => {
      showStep({ kind: 'encrypt', origin: String(request.origin ?? ''), operation, branchName, branchKey, maxBytes, windowId: undefined, resolve }, 'encrypt.html', ENCRYPT_WINDOW);
    });
  }

  async function heldKeyFor(branchKey: FileKeyView | null): Promise<FileKeyRecord | null> {
    if (!branchKey) return null;
    const open = await deps.openUnlocked();
    if (!open) return null;
    return (await financeOf(open.rawDataKey, open.vault)).keys.find((k) => k.keyId === branchKey.keyId) ?? null;
  }

  async function getFinanceRequest(requestId: unknown): Promise<{ request: FinanceRequestView }> {
    const id = String(requestId ?? '');
    if (exportSession && exportSession.requestId === id) return { request: exportSession.view };
    const entry = pending.get(id);
    if (!entry || entry.kind === 'saved') throw deps.fail('not-found');
    if (entry.kind === 'donor') return { request: { kind: 'donor', origin: entry.origin, operation: entry.operation } };
    if (entry.kind === 'pickDonor') return { request: { kind: 'pickDonor', origin: entry.origin, operation: entry.operation, donors: await donorChoices() } };
    const held = await heldKeyFor(entry.branchKey);
    return {
      request: {
        kind: 'encrypt',
        origin: entry.origin,
        operation: entry.operation,
        branchName: entry.branchName,
        branchKey: entry.branchKey,
        heldKey: held ? await infoOf(held) : null,
        maxBytes: entry.maxBytes,
        lastBackupAt: (await deps.settings()).lastBackupAt,
      },
    };
  }

  function readWindowFiles(files: unknown, maxBytes: number): { name: string; type: string; data: Bytes }[] {
    if (!Array.isArray(files) || files.length === 0) throw deps.fail('invalid', 'Choose at least one file.');
    return files.map((value: unknown) => {
      const file = value as Partial<WindowFile> | null;
      if (!file || typeof file.name !== 'string' || typeof file.data !== 'string') throw deps.fail('invalid');
      const data = fromBase64(file.data);
      if (data.length > maxBytes) throw deps.fail('invalid', `${file.name} is over the ${megabytes(maxBytes)} limit.`);
      return { name: safeFileName(file.name), type: typeof file.type === 'string' ? file.type : '', data };
    });
  }

  async function resolveFinanceEncrypt(request: RequestOf<'zt:resolveFinanceEncrypt'>): Promise<object> {
    const requestId = String(request.requestId ?? '');
    const entry = pending.get(requestId);
    if (!entry || entry.kind !== 'encrypt') throw deps.fail('not-found');
    if (request.decision !== 'encrypt') {
      endWindow(requestId);
      closeWindow(entry.windowId);
      entry.resolve({ refused: 'denied' });
      return {};
    }
    const plain = readWindowFiles(request.files, entry.maxBytes);
    const result = await deps.serialize(async (): Promise<Extract<EncryptFinanceFilesResult, { files: unknown }>> => {
      const { vault, rawDataKey } = await deps.requireUnlocked();
      const data = await financeOf(rawDataKey, vault);
      let key: FileKeyRecord;
      let newKey: FileKeyView | undefined;
      if (entry.branchKey) {
        const held = data.keys.find((k) => k.keyId === entry.branchKey!.keyId);
        if (!held) throw deps.fail('no-key', 'This computer does not have the branch file key. Import it first.');
        key = held;
      } else {
        key = await makeFileKey(entry.branchName, new Date(deps.now()));
        data.keys = [...data.keys, key];
        newKey = { keyId: key.keyId, fingerprint: key.fingerprint };
      }
      const files: FinanceFileCiphertext[] = [];
      const fileNames = { ...data.fileNames };
      for (const file of plain) {
        let code = newFileCode();
        while (fileNames[code.toLowerCase()] !== undefined) code = newFileCode();
        const envelope = await encryptFinanceFile(key, file);
        fileNames[code.toLowerCase()] = file.name;
        files.push({ fileName: code, ...envelope, size: fromBase64(envelope.ciphertext).length });
      }
      await writeFinance(rawDataKey, { keys: data.keys, fileNames });
      return newKey ? { files, newKey } : { files };
    });
    endWindow(requestId);
    closeWindow(entry.windowId);
    entry.resolve(result);
    return {};
  }

  // ---------------------------------------------------------------- open and save (board F4)

  async function keyFor(keyId: unknown): Promise<{ key: FileKeyRecord | null; rawDataKey: Bytes; vault: Vault } | null> {
    const open = await deps.openUnlocked();
    if (!open) return null;
    const data = await financeOf(open.rawDataKey, open.vault);
    return { key: data.keys.find((k) => k.keyId === String(keyId ?? '')) ?? null, ...open };
  }

  async function decryptOrFail(key: FileKeyRecord, envelope: { iv: unknown; ciphertext: unknown }) {
    if (typeof envelope.iv !== 'string' || typeof envelope.ciphertext !== 'string') throw deps.fail('invalid');
    try {
      return await decryptFinanceFile(key, { iv: envelope.iv, ciphertext: envelope.ciphertext });
    } catch (error) {
      if (error instanceof FinanceFileError) throw deps.fail('invalid', error.message);
      throw deps.fail('invalid', 'This file does not open with the branch file key.');
    }
  }

  /** Remembers the real name of a file code this computer did not know, so its marker shows the name. */
  async function learnFileName(fileCode: unknown, name: string): Promise<void> {
    const code = typeof fileCode === 'string' ? fileCode.trim().toLowerCase() : '';
    if (!/^f-[0-9a-z]{8}$/.test(code)) return;
    await deps.serialize(async () => {
      const { vault, rawDataKey } = await deps.requireUnlocked();
      const data = await financeOf(rawDataKey, vault);
      if (data.fileNames[code] === name) return;
      await writeFinance(rawDataKey, { ...data, fileNames: { ...data.fileNames, [code]: name } });
    });
  }

  async function openFinanceFile(request: RequestOf<'zt:openFinanceFile'>): Promise<FinanceSavedResult> {
    const found = await keyFor(request.keyId);
    if (!found) return { refused: 'locked' };
    if (!found.key) return { refused: 'no-key' };
    const file = await decryptOrFail(found.key, request);
    await learnFileName(request.fileName, file.name);
    const requestId = crypto.randomUUID();
    return new Promise<FinanceSavedResult>((resolve) => {
      const entry: SavedEntry = { kind: 'saved', file: { name: file.name, type: file.type, data: toBase64(file.data) }, windowId: undefined, resolve };
      openWindow(requestId, 'saved.html', SAVED_WINDOW, entry, () => resolve({ refused: 'denied' }));
    });
  }

  async function takeSavedFile(requestId: unknown): Promise<object> {
    const id = String(requestId ?? '');
    const entry = pending.get(id);
    if (!entry || entry.kind !== 'saved') throw deps.fail('not-found');
    endWindow(id);
    entry.resolve({ saved: true });
    return { file: entry.file };
  }

  // ---------------------------------------------------------------- bulk export (boards F7-F9)

  async function startFinanceBulkExport(request: RequestOf<'zt:startFinanceBulkExport'>): Promise<StartFinanceBulkExportResult> {
    const label = text(request.label, MAX_EXPORT_LABEL_LENGTH);
    const fileCount = count(request.fileCount);
    const fileBytes = count(request.fileBytes);
    const csvCount = count(request.csvCount);
    if (!label || fileCount === null || fileBytes === null || csvCount === null) throw deps.fail('invalid');
    if (!(await deps.openUnlocked())) return { refused: 'locked' };
    const view: ExportSession['view'] = { kind: 'export', origin: String(request.origin ?? ''), label, fileCount, fileBytes, csvCount };
    // One export window at a time (#4464). While it writes files, it comes to the front and the new request is refused as busy.
    // Before the admin presses Start, the same export takes the open window over, and another export replaces it.
    const open = exportSession;
    if (open && (open.ready || sameExport(open.view, view))) {
      focusWindow(open.windowId);
      if (open.ready) return { refused: 'busy' };
      return new Promise<StartFinanceBulkExportResult>((resolve) => {
        const older = open.resolveStart;
        open.resolveStart = resolve;
        older?.({ refused: 'denied' });
      });
    }
    if (open) {
      endExport(open);
      closeWindow(open.windowId);
    }
    const requestId = crypto.randomUUID();
    return new Promise<StartFinanceBulkExportResult>((resolve) => {
      const session: ExportSession = {
        requestId,
        view,
        windowId: undefined,
        port: null,
        ready: false,
        fill: true,
        fileCount: 0,
        csvCount: 0,
        resolveStart: resolve,
        acks: new Map(),
      };
      exportSession = session;
      deps.windows
        .create({ url: deps.getURL(`export.html?requestId=${requestId}`), type: 'popup', ...ENCRYPT_WINDOW })
        .then((win) => {
          if (exportSession === session) session.windowId = win.id;
          else closeWindow(win.id);
        })
        .catch(() => endExport(session));
    });
  }

  function sameExport(open: ExportSession['view'], next: ExportSession['view']): boolean {
    return (
      open.origin === next.origin &&
      open.label === next.label &&
      open.fileCount === next.fileCount &&
      open.fileBytes === next.fileBytes &&
      open.csvCount === next.csvCount
    );
  }

  /** Ends the export. A page still waiting on the start, and every file still waiting to be written, are refused. */
  function endExport(session: ExportSession): void {
    if (exportSession !== session) return;
    exportSession = null;
    session.resolveStart?.({ refused: 'denied' });
    session.resolveStart = null;
    for (const ack of session.acks.values()) ack.reject(new Error('The export window closed.'));
    session.acks.clear();
  }

  function activeSession(): ExportSession | null {
    return exportSession && exportSession.ready && exportSession.port ? exportSession : null;
  }

  /** Hands one message to the export window and waits for it to say it wrote the file. */
  function toWindow(session: ExportSession, message: ExportPortMessage): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      session.acks.set(message.id, { resolve, reject });
      try {
        session.port!.postMessage!(message);
      } catch {
        session.acks.delete(message.id);
        reject(new Error('The export window closed.'));
      }
    });
  }

  async function writeToFolder(session: ExportSession, name: string, data: string): Promise<FinanceSavedResult> {
    try {
      await toWindow(session, { id: crypto.randomUUID(), kind: 'file', name, data });
    } catch (error) {
      if (exportSession !== session) return { refused: 'denied' };
      throw deps.fail('invalid', error instanceof Error ? error.message : 'The file could not be written.');
    }
    return { saved: true };
  }

  async function financeBulkExportFile(request: RequestOf<'zt:financeBulkExportFile'>): Promise<FinanceSavedResult> {
    const session = activeSession();
    if (!session) return { refused: 'denied' };
    const found = await keyFor(request.keyId);
    if (!found) return { refused: 'locked' };
    if (!found.key) return { refused: 'no-key' };
    const file = await decryptOrFail(found.key, request);
    const result = await writeToFolder(session, file.name, toBase64(file.data));
    if ('saved' in result) session.fileCount += 1;
    return result;
  }

  async function financeBulkExportCsv(request: RequestOf<'zt:financeBulkExportCsv'>): Promise<FinanceSavedResult> {
    const session = activeSession();
    if (!session) return { refused: 'denied' };
    if (typeof request.csv !== 'string' || typeof request.fileName !== 'string') throw deps.fail('invalid');
    let csv = request.csv;
    if (session.fill) {
      const open = await deps.openUnlocked();
      if (!open) return { refused: 'locked' };
      const list = await deps.serialize(() => deps.people(open.rawDataKey, open.vault));
      csv = fillDonorNames(csv, list, ['name']).text;
    }
    const result = await writeToFolder(session, safeFileName(request.fileName), utf8Base64(csv));
    if ('saved' in result) session.csvCount += 1;
    return result;
  }

  async function finishFinanceBulkExport(request: RequestOf<'zt:finishFinanceBulkExport'>): Promise<FinanceSavedResult> {
    const session = activeSession();
    if (!session) return { refused: 'denied' };
    const failedCount = count(request.failedCount) ?? 0;
    try {
      await toWindow(session, { id: crypto.randomUUID(), kind: 'done', fileCount: session.fileCount, csvCount: session.csvCount, failedCount, filled: session.fill });
    } catch {
      return { refused: 'denied' };
    }
    if (exportSession === session) exportSession = null;
    return { saved: true };
  }

  function exportReady(request: RequestOf<'zt:exportReady'>): object {
    const session = exportSession;
    if (!session || session.requestId !== String(request.requestId ?? '') || !session.port) throw deps.fail('not-found');
    session.ready = true;
    session.fill = request.fill === true;
    session.resolveStart?.({ ready: true });
    session.resolveStart = null;
    return {};
  }

  function cancelExport(request: RequestOf<'zt:cancelExport'>): object {
    const session = exportSession;
    if (session && session.requestId === String(request.requestId ?? '')) {
      endExport(session);
      closeWindow(session.windowId);
    }
    return {};
  }

  function onPort(port: Port): boolean {
    if (!port.name.startsWith(EXPORT_PORT_PREFIX)) return false;
    const session = exportSession;
    if (!session || session.requestId !== port.name.slice(EXPORT_PORT_PREFIX.length)) return true;
    session.port = port;
    port.onMessage.addListener((message) => {
      const value = (message ?? {}) as { id?: unknown; ok?: unknown; error?: unknown };
      const ack = typeof value.id === 'string' ? session.acks.get(value.id) : undefined;
      if (!ack || typeof value.id !== 'string') return;
      session.acks.delete(value.id);
      if (value.ok === true) ack.resolve();
      else ack.reject(new Error(typeof value.error === 'string' && value.error ? value.error : 'The file could not be written.'));
    });
    port.onDisconnect.addListener(() => endExport(session));
    return true;
  }

  // ---------------------------------------------------------------- key screens, key file, fill names

  async function getFileKeys(): Promise<object> {
    const { vault, rawDataKey } = await deps.requireUnlocked();
    const data = await financeOf(rawDataKey, vault);
    return { keys: await Promise.all(data.keys.map(infoOf)), lastBackupAt: (await deps.settings()).lastBackupAt };
  }

  async function importKeyFile(request: RequestOf<'importKeyFile'>): Promise<object> {
    const file = parseKeyFile(String(request.text ?? ''));
    let key: FileKeyRecord;
    try {
      key = await openKeyFile(file, String(request.code ?? ''), new Date(deps.now()));
    } catch (error) {
      if (error instanceof WrongSecretError) throw deps.fail('wrong-secret', 'That key file code is not right');
      if (error instanceof KeyFileFormatError) throw deps.fail('bad-file', error.message);
      throw deps.fail('invalid');
    }
    return deps.serialize(async () => {
      const { vault, rawDataKey } = await deps.requireUnlocked();
      const data = await financeOf(rawDataKey, vault);
      await writeFinance(rawDataKey, mergeFinanceData(data, { keys: [key], fileNames: {} }));
      return { key: await infoOf(key) };
    });
  }

  async function exportKeyFile(request: RequestOf<'exportKeyFile'>): Promise<object> {
    const { vault, rawDataKey } = await deps.requireRecentCheck();
    const key = (await financeOf(rawDataKey, vault)).keys.find((k) => k.keyId === String(request.keyId ?? ''));
    if (!key) throw deps.fail('not-found');
    const { code, text: fileText } = await makeKeyFile(key, new Date(deps.now()));
    return { fileName: `branch-file-key-${key.keyId}.ztkey`, text: fileText, code };
  }

  async function openLocalFinanceFile(request: RequestOf<'openLocalFinanceFile'>): Promise<object> {
    let envelope: { keyId?: unknown; iv?: unknown; ciphertext?: unknown };
    try {
      envelope = JSON.parse(String(request.text ?? '')) as typeof envelope;
    } catch {
      throw deps.fail('bad-file', 'This file is not an encrypted finance file.');
    }
    if (!envelope || typeof envelope.keyId !== 'string') throw deps.fail('bad-file', 'This file is not an encrypted finance file.');
    const found = await keyFor(envelope.keyId);
    if (!found) throw deps.fail('locked');
    if (!found.key) throw deps.fail('no-key', 'This computer does not have the key for this file.');
    const file = await decryptOrFail(found.key, { iv: envelope.iv, ciphertext: envelope.ciphertext });
    return { file: { name: file.name, type: file.type, data: toBase64(file.data) } };
  }

  function fillFields(value: unknown): FillField[] {
    return Array.isArray(value) ? FILL_FIELDS.filter((field) => value.includes(field)) : [];
  }

  async function listForFill(): Promise<PersonRecord[]> {
    const { vault, rawDataKey } = await deps.requireUnlocked();
    return deps.people(rawDataKey, vault);
  }

  async function mergeFinance(rawDataKey: Bytes, incoming: FinanceData): Promise<void> {
    const latest = await deps.readVault();
    if (!latest) throw deps.fail('setup-needed');
    const current = await financeOf(rawDataKey, latest);
    await writeFinance(rawDataKey, mergeFinanceData(current, incoming));
  }

  function fromPage(request: Request): Promise<unknown> | null {
    switch (request.type) {
      case 'zt:enterDonor':
        return enterDonor(request);
      case 'zt:pickDonor':
        return pickDonor(request);
      case 'zt:encryptFinanceFiles':
        return encryptFinanceFiles(request);
      case 'zt:openFinanceFile':
        return openFinanceFile(request);
      case 'zt:startFinanceBulkExport':
        return startFinanceBulkExport(request);
      case 'zt:financeBulkExportFile':
        return financeBulkExportFile(request);
      case 'zt:financeBulkExportCsv':
        return financeBulkExportCsv(request);
      case 'zt:finishFinanceBulkExport':
        return finishFinanceBulkExport(request);
      default:
        return null;
    }
  }

  function fromExtension(request: Request): Promise<unknown> | null {
    switch (request.type) {
      case 'zt:getFinanceRequest':
        return getFinanceRequest(request.requestId);
      case 'zt:resolveDonor':
        return resolveDonor(request);
      case 'zt:resolvePickDonor':
        return resolvePickDonor(request);
      case 'zt:resolveFinanceEncrypt':
        return resolveFinanceEncrypt(request);
      case 'zt:takeSavedFile':
        return takeSavedFile(request.requestId);
      case 'zt:exportReady':
        return Promise.resolve().then(() => exportReady(request));
      case 'zt:cancelExport':
        return Promise.resolve().then(() => cancelExport(request));
      case 'getFileKeys':
        return getFileKeys();
      case 'importKeyFile':
        return importKeyFile(request);
      case 'exportKeyFile':
        return exportKeyFile(request);
      case 'openLocalFinanceFile':
        return openLocalFinanceFile(request);
      case 'previewFillCsv':
        return listForFill().then((list) => ({ counts: previewFill(String(request.text ?? ''), list) }));
      case 'fillCsv':
        return listForFill().then((list) => ({ result: fillDonorNames(String(request.text ?? ''), list, fillFields(request.fields)) }));
      default:
        return null;
    }
  }

  function onWindowRemoved(windowId: number): void {
    for (const [id, entry] of pending) {
      if (entry.windowId !== windowId) continue;
      endWindow(id);
      entry.resolve({ refused: 'denied' });
    }
    if (exportSession && exportSession.windowId === windowId) endExport(exportSession);
  }

  async function fileNames(rawDataKey: Bytes, vault: Vault): Promise<Record<string, string>> {
    return (await financeOf(rawDataKey, vault)).fileNames;
  }

  return { fromPage, fromExtension, onPort, onWindowRemoved, financeOf, mergeFinance, fileNames };
}
