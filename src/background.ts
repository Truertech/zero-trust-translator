/**
 * The service worker. It is the only part of the extension that
 * holds the data key, and it holds it in `chrome.storage.session` only:
 * memory that Chrome clears when it closes, readable by extension pages and
 * this worker (`TRUSTED_CONTEXTS`), never by a content script. A content
 * script asks for names by runtime message and gets the names of the
 * markers it found, and nothing else.
 *
 * A Manifest V3 service worker stops when it is idle and starts again on
 * the next event, so no state lives in a variable here: every request reads
 * storage again.
 */
import { ensureCoded, isRefCode, resolveCodeConflicts, type CodeHistory } from './code';
import { applyCsv, mergePeople, previewCsv, type ImportResult } from './import';
import {
  AUTO_LOCK_CHOICES,
  CEREMONY_PORT,
  CHECK_WINDOW_MS,
  MAX_SEND_OPERATION_LENGTH,
  PASSWORD_LOCKOUT_MS,
  REFRESH_MESSAGE,
  type AllowRequestView,
  type AutoLockMinutes,
  type CeremonyOp,
  type CheckForUpdateResult,
  type EncryptForSendResult,
  type ErrorCode,
  type Failure,
  type ListCodesResult,
  type LockReason,
  type MethodView,
  type PasskeyMessage,
  type Request,
  type ScreenHash,
  type ScreenPage,
  SCREEN_WINDOWS,
  type SecretMessage,
  type SendRow,
  type Settings,
  type StateView,
  type VersionResult,
} from './messages';
import { passwordAccepted } from './password';
import { createFinance } from './background-finance';
import { canText } from './consent';
import { normaliseUkMobile } from './phone-number';
import { encryptBatch } from './send-crypto';
import { LEGACY_STORAGE_KEY, ListError, addPerson, peopleFromLegacy, removePerson, renameUser, sortPeople } from './store';
import { MissingIdColumnError, usernameKey, type DetailField, type PersonRecord } from './types';
import { walledKeyFor, type WalledKey } from './walled-keys';
import {
  BackupFormatError,
  WrongSecretError,
  fromBase64,
  makeBackup,
  makePasskeyMethod,
  makePasswordMethod,
  makeRawDataKey,
  makeRecoveryCode,
  makeRecoveryMethod,
  openBackupWithFinance,
  openCodeHistory,
  openList,
  openWithSecret,
  parseBackup,
  sealCodeHistory,
  sealList,
  toBase64,
  type Bytes,
  type PasskeyKind,
  type Secret,
  type UnlockMethod,
  type Vault,
} from './vault';

export const VAULT_KEY = 'zt-vault-v1';
export const SETTINGS_KEY = 'zt-settings-v1';
export const LOCKOUT_KEY = 'zt-lockout-v1';
export const UNLOCKED_KEY = 'zt-unlocked-v1';
export const SETUP_KEY = 'zt-setup-v1';
export const LOCK_REASON_KEY = 'zt-lock-reason-v1';
/** When the PC locked, if "Lock when this PC locks" is off. Cleared by a lock. */
export const PC_LOCKED_AT_KEY = 'zt-pc-locked-at-v1';
/** The screens a page may ask `openScreen` for. */
const SCREEN_HASHES: Record<ScreenPage, readonly (ScreenHash | undefined)[]> = {
  'popup.html': [undefined, '#export', '#import'],
  'options.html': [undefined, '#password'],
};

export { CHECK_WINDOW_MS, PASSWORD_LOCKOUT_MS };
export const MAX_PASSWORD_FAILURES = 5;

const CEREMONY_OPS: readonly CeremonyOp[] = ['unlock', 'check', 'setup', 'add'];

export const DEFAULT_SETTINGS: Settings = { autoLockMinutes: 15, lockWhenPcLocks: true, lastBackupAt: null };

const MESSAGES: Record<ErrorCode, string> = {
  forbidden: 'This request is not allowed.',
  'setup-needed': 'Finish setting up the list first.',
  'not-in-setup': 'The list is already set up.',
  locked: 'Unlock the list first.',
  'check-needed': 'Confirm it is you first.',
  'wrong-secret': 'That password is not right',
  'password-locked-out': 'Too many wrong passwords. Try again in 5 minutes.',
  invalid: 'That is not valid.',
  'last-method': 'The last way to unlock the list cannot be removed.',
  'not-found': 'That was not found.',
  'bad-file': 'This file is not a Zero Trust Translator backup.',
  'no-key': 'This computer does not have the branch file key.',
};

const WRONG_SECRET_MESSAGES: Record<SecretMessage['type'], string> = {
  password: 'That password is not right',
  recovery: 'That recovery code is not right',
  passkey: 'That key does not open this list',
};

interface StorageArea {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  clear(): Promise<void>;
}

interface Port {
  name: string;
  onMessage: { addListener(fn: (message: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
  postMessage?(message: unknown): void;
}

export interface MessageSender {
  id?: string;
  url?: string;
  tab?: { id?: number };
}

/** The part of the `chrome` API this worker uses, so the unit tests can give a fake. */
export interface ChromeApi {
  runtime: {
    id: string;
    getURL(path: string): string;
    getManifest(): { version: string; content_scripts?: { matches?: string[]; js?: string[] }[] };
    onMessage: { addListener(fn: (message: unknown, sender: MessageSender, sendResponse: (r: unknown) => void) => boolean | void): void };
    onConnect: { addListener(fn: (port: Port) => void): void };
    /**
     * The open pages of this extension. It needs no permission, and it finds a
     * Translator window after a lock cleared `storage.session` (#4478).
     */
    getContexts(filter: { contextTypes: 'TAB'[] }): Promise<{ tabId: number; windowId: number; documentUrl?: string }[]>;
    /** Asks the Chrome Web Store for a newer version. Chrome answers `throttled` when asked too often. */
    requestUpdateCheck(): Promise<{ status: string; version?: string }>;
    /** Restarts the extension. A downloaded update is installed by the restart. */
    reload(): void;
    /** Fires when Chrome has downloaded a newer version and waits for the worker to stop. */
    onUpdateAvailable: { addListener(fn: (details: { version: string }) => void): void };
    onInstalled: { addListener(fn: (details: { reason: string }) => void): void };
  };
  /** Puts the content script back into the open platform tabs after an update. */
  scripting: {
    executeScript(injection: { target: { tabId: number }; files: string[] }): Promise<unknown>;
  };
  storage: {
    local: StorageArea;
    session: StorageArea & { setAccessLevel(options: { accessLevel: string }): Promise<void> };
  };
  idle: {
    setDetectionInterval(seconds: number): void;
    onStateChanged: { addListener(fn: (state: string) => void): void };
  };
  tabs: {
    query(query: object): Promise<{ id?: number }[]>;
    sendMessage(tabId: number, message: unknown): Promise<unknown>;
    /** Points a Translator window at another screen of the extension's own pages. */
    update(tabId: number, properties: { url: string }): Promise<unknown>;
    reload(tabId: number): Promise<void>;
  };
  /**
   * The toolbar popup. `openPopup` throws when Chrome has no focused browser
   * window, and is missing before Chrome 127; the caller then opens a
   * Translator window.
   */
  action?: {
    openPopup?(): Promise<void>;
  };
  windows: {
    create(createData: { url: string; type: 'popup'; width: number; height: number }): Promise<{ id?: number }>;
    remove(windowId: number): Promise<void>;
    update(windowId: number, updateInfo: { focused: true; state: 'normal' }): Promise<unknown>;
    get(windowId: number): Promise<{ type?: string }>;
    onRemoved: { addListener(fn: (windowId: number) => void): void };
  };
}

interface Unlocked {
  dataKey: string;
  lastCheckAt: number;
}

interface PendingSetup {
  dataKey: string;
  methods: UnlockMethod[];
}

interface Lockout {
  failures: number;
  lockedUntil: number | null;
}

class RequestError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string = MESSAGES[code],
  ) {
    super(message);
  }
}

function view(method: UnlockMethod): MethodView {
  if (method.type === 'passkey') {
    const { id, type, createdAt, kind, name, credentialId, prfSalt, transports, lastUsedAt } = method;
    return { id, type, createdAt, kind, name, credentialId, prfSalt, transports, lastUsedAt };
  }
  if (method.type === 'recovery') {
    return { id: method.id, type: method.type, createdAt: method.createdAt, usedAt: method.usedAt };
  }
  return { id: method.id, type: method.type, createdAt: method.createdAt };
}

function toSecret(secret: SecretMessage): Secret {
  if (secret.type === 'passkey') {
    return { type: 'passkey', credentialId: secret.credentialId, prfOutput: fromBase64(secret.prfOutput) };
  }
  return secret;
}

function unlockingMethods(methods: UnlockMethod[]): UnlockMethod[] {
  return methods.filter((m) => m.type !== 'recovery');
}

export interface Background {
  handle(request: Request, sender: MessageSender): Promise<unknown>;
  onIdleState(state: string): Promise<void>;
  onCeremonyPort(port: Port): void;
  onWindowRemoved(windowId: number): void;
  onUpdateAvailable(): void;
  onInstalled(details: { reason: string }): Promise<void>;
  start(): Promise<void>;
}

/**
 * How long the worker waits for Chrome to finish the download of an update
 * before it restarts anyway. The restart also waits this long so the page
 * gets its `updating` answer before the worker stops.
 */
export const UPDATE_RELOAD_FALLBACK_MS = 3000;

export function createBackground(api: ChromeApi, now: () => number = () => Date.now()): Background {
  const local = api.storage.local;
  const session = api.storage.session;

  // One request at a time changes storage, so two quick clicks never read
  // the same vault and lose the first write.
  let queue: Promise<unknown> = Promise.resolve();
  function serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = queue.then(run);
    queue = result.catch(() => undefined);
    return result;
  }

  async function read<T>(area: StorageArea, key: string): Promise<T | undefined> {
    return (await area.get(key))[key] as T | undefined;
  }

  async function settings(): Promise<Settings> {
    return { ...DEFAULT_SETTINGS, ...(await read<Partial<Settings>>(local, SETTINGS_KEY)) };
  }

  async function lockout(): Promise<Lockout> {
    return (await read<Lockout>(local, LOCKOUT_KEY)) ?? { failures: 0, lockedUntil: null };
  }

  async function vault(): Promise<Vault | undefined> {
    return read<Vault>(local, VAULT_KEY);
  }

  async function requireVault(): Promise<Vault> {
    const current = await vault();
    if (!current) {
      throw new RequestError('setup-needed');
    }
    return current;
  }

  async function unlocked(): Promise<Unlocked | undefined> {
    return read<Unlocked>(session, UNLOCKED_KEY);
  }

  async function requireUnlocked(): Promise<{ vault: Vault; state: Unlocked; rawDataKey: Bytes }> {
    const current = await requireVault();
    const state = await unlocked();
    if (!state) {
      throw new RequestError('locked');
    }
    return { vault: current, state, rawDataKey: fromBase64(state.dataKey) };
  }

  /** The guard on Export, Delete my list and every change to the unlock methods. */
  async function requireRecentCheck(): Promise<{ vault: Vault; state: Unlocked; rawDataKey: Bytes }> {
    const current = await requireUnlocked();
    if (now() - current.state.lastCheckAt > CHECK_WINDOW_MS) {
      throw new RequestError('check-needed');
    }
    return current;
  }

  /**
   * Reads the list, giving a code to any person who has none yet —
   * every person made before this feature existed — and a first and last
   * name split from `name` to any person who has neither. `ensureCoded` is the one
   * path a fresh person and a legacy person both go through: the first read
   * after an upgrade persists the codes it minted, so a later read of the
   * same list never mints a second code for the same person.
   */
  async function people(rawDataKey: Bytes, current: Vault): Promise<PersonRecord[]> {
    return codedPeople(rawDataKey, current, ensureCoded);
  }

  /**
   * The list for an SMS operation: `people()`, then the code clean-up
   * (`resolveCodeConflicts`), persisted when it changes a code.
   */
  async function smsPeople(rawDataKey: Bytes, current: Vault): Promise<PersonRecord[]> {
    return codedPeople(rawDataKey, current, (list, history) => {
      const coded = ensureCoded(list, history);
      return resolveCodeConflicts(coded.people, coded.history);
    });
  }

  /**
   * Opens the list and the email-to-code history, runs `step` on them, and
   * seals both again when `step` changed a code or the history. The history
   * keeps an email's code after the person is deleted, so the same person
   * added again gets the same code.
   */
  async function codedPeople(
    rawDataKey: Bytes,
    current: Vault,
    step: (list: PersonRecord[], history: CodeHistory) => { people: PersonRecord[]; history: CodeHistory },
  ): Promise<PersonRecord[]> {
    const list = await openList(rawDataKey, current.data);
    const history = await openCodeHistory(rawDataKey, current.codeHistory);
    const next = step(list, history);
    const codesChanged = next.people.some((p, i) => p.code !== list[i]?.code || p.firstName !== list[i]?.firstName || p.lastName !== list[i]?.lastName);
    const historyChanged = JSON.stringify(next.history) !== JSON.stringify(history);
    if (codesChanged || historyChanged) {
      await writeVault({
        ...current,
        data: codesChanged ? await sealList(rawDataKey, next.people) : current.data,
        codeHistory: await sealCodeHistory(rawDataKey, next.history),
      });
    }
    return next.people;
  }

  async function writeVault(next: Vault): Promise<void> {
    await local.set({ [VAULT_KEY]: next });
  }

  async function writePeople(rawDataKey: Bytes, current: Vault, list: PersonRecord[]): Promise<void> {
    // `people()` may have sealed a new code history since `current` was read.
    const latest = (await vault()) ?? current;
    await writeVault({ ...latest, data: await sealList(rawDataKey, list) });
    await broadcast();
  }

  async function broadcast(): Promise<void> {
    const tabs = await api.tabs.query({});
    await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined) {
          return;
        }
        try {
          await api.tabs.sendMessage(tab.id, { type: REFRESH_MESSAGE });
        } catch {
          // No content script in that tab (any page but the branch platform).
        }
      }),
    );
  }

  const finance = createFinance({
    getURL: (path) => api.runtime.getURL(path),
    windows: api.windows,
    now,
    serialize,
    openUnlocked: async () => {
      const current = await vault();
      const open = current ? await unlocked() : undefined;
      return current && open ? { vault: current, rawDataKey: fromBase64(open.dataKey) } : null;
    },
    requireUnlocked,
    requireRecentCheck,
    people,
    writePeople,
    readVault: vault,
    writeVault,
    broadcast,
    settings,
    fail: (code, message) => new RequestError(code, message),
  });

  async function lock(reason: LockReason): Promise<void> {
    await session.clear();
    await session.set({ [LOCK_REASON_KEY]: reason });
    await broadcast();
  }

  async function applyIdleInterval(): Promise<void> {
    api.idle.setDetectionInterval((await settings()).autoLockMinutes * 60);
  }

  /** Counts a wrong password, and starts the 5-minute lockout on the fifth in a row. */
  async function passwordFailed(): Promise<never> {
    const current = await lockout();
    const failures = current.failures + 1;
    if (failures >= MAX_PASSWORD_FAILURES) {
      await local.set({ [LOCKOUT_KEY]: { failures: 0, lockedUntil: now() + PASSWORD_LOCKOUT_MS } });
      throw new RequestError('password-locked-out');
    }
    await local.set({ [LOCKOUT_KEY]: { failures, lockedUntil: null } });
    throw new RequestError('wrong-secret');
  }

  /** Opens the vault with a secret, with the wrong-password count and the lockout. */
  async function openVault(current: Vault, secret: SecretMessage): Promise<{ rawDataKey: Bytes; method: UnlockMethod }> {
    if (secret.type === 'password') {
      const { lockedUntil } = await lockout();
      if (lockedUntil !== null && now() < lockedUntil) {
        throw new RequestError('password-locked-out');
      }
    }
    try {
      const opened = await openWithSecret(current.methods, toSecret(secret));
      if (secret.type === 'password') {
        await local.set({ [LOCKOUT_KEY]: { failures: 0, lockedUntil: null } });
      }
      return opened;
    } catch (error) {
      if (!(error instanceof WrongSecretError)) {
        throw error;
      }
      if (secret.type === 'password') {
        return passwordFailed();
      }
      throw new RequestError('wrong-secret', WRONG_SECRET_MESSAGES[secret.type]);
    }
  }

  /** Writes when a passkey or the recovery code was last used on the Security page. */
  async function markUsed(current: Vault, method: UnlockMethod): Promise<void> {
    if (method.type === 'password') {
      return;
    }
    const stamp = new Date(now()).toISOString();
    const methods = current.methods.map((m) => {
      if (m.id !== method.id) {
        return m;
      }
      return m.type === 'passkey' ? { ...m, lastUsedAt: stamp } : { ...m, usedAt: stamp };
    });
    await writeVault({ ...current, methods });
  }

  function validPasskey(passkey: PasskeyMessage | undefined): passkey is PasskeyMessage {
    return (
      !!passkey &&
      (passkey.kind === 'platform' || passkey.kind === 'cross-platform') &&
      typeof passkey.credentialId === 'string' &&
      passkey.credentialId.length > 0 &&
      typeof passkey.prfSalt === 'string' &&
      typeof passkey.prfOutput === 'string' &&
      fromBase64(passkey.prfOutput).length >= 32
    );
  }

  function passkeyName(passkey: PasskeyMessage): string {
    const name = typeof passkey.name === 'string' ? passkey.name.trim() : '';
    if (name.length > 0) {
      return name.slice(0, 60);
    }
    return passkey.kind === 'platform' ? 'Windows Hello' : 'Security key';
  }

  async function newPasskeyMethod(rawDataKey: Bytes, passkey: PasskeyMessage | undefined): Promise<UnlockMethod> {
    if (!validPasskey(passkey)) {
      throw new RequestError('invalid');
    }
    return makePasskeyMethod(
      rawDataKey,
      {
        kind: passkey.kind,
        name: passkeyName(passkey),
        credentialId: passkey.credentialId,
        prfSalt: passkey.prfSalt,
        prfOutput: fromBase64(passkey.prfOutput),
        transports: Array.isArray(passkey.transports) ? passkey.transports.filter((t) => typeof t === 'string') : [],
      },
      new Date(now()),
    );
  }

  function requirePassword(password: unknown): string {
    if (typeof password !== 'string' || !passwordAccepted(password)) {
      throw new RequestError('invalid', 'Use at least 12 characters, and not a common password.');
    }
    return password;
  }

  async function pendingSetup(): Promise<PendingSetup> {
    if (await vault()) {
      throw new RequestError('not-in-setup');
    }
    const pending = await read<PendingSetup>(session, SETUP_KEY);
    if (pending) {
      return pending;
    }
    const fresh: PendingSetup = { dataKey: toBase64(await makeRawDataKey()), methods: [] };
    await session.set({ [SETUP_KEY]: fresh });
    return fresh;
  }

  /** Keeps one method of a type in setup: a new password replaces the old one. */
  async function addToSetup(pending: PendingSetup, method: UnlockMethod): Promise<void> {
    const methods = method.type === 'passkey' ? [...pending.methods, method] : [...pending.methods.filter((m) => m.type !== method.type), method];
    await session.set({ [SETUP_KEY]: { ...pending, methods } });
  }

  async function state(): Promise<StateView> {
    const current = await vault();
    const currentSettings = await settings();
    const { lockedUntil } = await lockout();
    const base = {
      version: api.runtime.getManifest().version,
      settings: currentSettings,
      passwordLockedUntil: lockedUntil !== null && now() < lockedUntil ? lockedUntil : null,
      now: now(),
    };
    if (!current) {
      const pending = await read<PendingSetup>(session, SETUP_KEY);
      const methods = pending?.methods ?? [];
      return {
        ...base,
        phase: 'setup',
        methods: methods.map(view),
        lockReason: null,
        lastCheckAt: null,
        peopleCount: null,
        setupRecoveryMade: methods.some((m) => m.type === 'recovery'),
      };
    }
    const open = await unlocked();
    return {
      ...base,
      phase: open ? 'unlocked' : 'locked',
      methods: current.methods.map(view),
      lockReason: open ? null : ((await read<LockReason>(session, LOCK_REASON_KEY)) ?? null),
      lastCheckAt: open ? open.lastCheckAt : null,
      peopleCount: open ? (await people(fromBase64(open.dataKey), current)).length : null,
      setupRecoveryMade: true,
    };
  }

  async function importResultFor(list: PersonRecord[], incoming: PersonRecord[]): Promise<{ people: PersonRecord[]; result: ImportResult }> {
    const merged = mergePeople(list, incoming);
    return {
      people: merged.people,
      result: { kind: 'backup', added: merged.added, updated: merged.updated, unchanged: merged.unchanged, skipped: [] },
    };
  }

  async function run(request: Request): Promise<object> {
    switch (request.type) {
      case 'getState':
        return { state: await state() };

      case 'setupAddPassword': {
        const password = requirePassword(request.password);
        const pending = await pendingSetup();
        await addToSetup(pending, await makePasswordMethod(fromBase64(pending.dataKey), password, new Date(now())));
        return {};
      }

      case 'setupAddPasskey': {
        const pending = await pendingSetup();
        await addToSetup(pending, await newPasskeyMethod(fromBase64(pending.dataKey), request.passkey));
        return {};
      }

      case 'setupMakeRecovery': {
        const pending = await pendingSetup();
        if (unlockingMethods(pending.methods).length === 0) {
          throw new RequestError('invalid', 'Choose how you unlock the list first.');
        }
        const code = makeRecoveryCode();
        await addToSetup(pending, await makeRecoveryMethod(fromBase64(pending.dataKey), code, new Date(now())));
        return { code };
      }

      case 'setupFinish': {
        const pending = await pendingSetup();
        if (unlockingMethods(pending.methods).length === 0 || !pending.methods.some((m) => m.type === 'recovery') || request.saved !== true) {
          throw new RequestError('invalid', 'Choose how you unlock the list, and save the recovery code.');
        }
        const rawDataKey = fromBase64(pending.dataKey);
        // A v0.1.0 list is kept: it goes into the vault, then the plain key goes.
        const legacy = peopleFromLegacy(await read<unknown>(local, LEGACY_STORAGE_KEY));
        await writeVault({
          version: 1,
          createdAt: new Date(now()).toISOString(),
          data: await sealList(rawDataKey, legacy),
          methods: pending.methods,
        });
        await local.remove(LEGACY_STORAGE_KEY);
        await session.clear();
        await session.set({ [UNLOCKED_KEY]: { dataKey: pending.dataKey, lastCheckAt: now() } satisfies Unlocked });
        await applyIdleInterval();
        await broadcast();
        return {};
      }

      case 'unlock': {
        const current = await requireVault();
        const { rawDataKey, method } = await openVault(current, request.secret);
        await markUsed(current, method);
        await session.clear();
        await session.set({ [UNLOCKED_KEY]: { dataKey: toBase64(rawDataKey), lastCheckAt: now() } satisfies Unlocked });
        await broadcast();
        return {};
      }

      case 'check': {
        const { vault: current, state: open } = await requireUnlocked();
        const { method } = await openVault(current, request.secret);
        await markUsed(current, method);
        await session.set({ [UNLOCKED_KEY]: { ...open, lastCheckAt: now() } });
        return {};
      }

      case 'lock':
        // A lock in setup would clear the setup in progress.
        await requireVault();
        await lock('manual');
        return {};

      case 'getPeople': {
        const { vault: current, rawDataKey } = await requireUnlocked();
        return { people: sortPeople(await people(rawDataKey, current)) };
      }

      case 'addPerson': {
        const { vault: current, rawDataKey } = await requireUnlocked();
        await writePeople(rawDataKey, current, addPerson(await people(rawDataKey, current), String(request.username ?? ''), String(request.email ?? '')));
        return {};
      }

      case 'renameUser': {
        const { vault: current, rawDataKey } = await requireUnlocked();
        const list = await people(rawDataKey, current);
        if (!list.some((p) => usernameKey(p.username) === usernameKey(String(request.from ?? '')))) {
          throw new RequestError('not-found');
        }
        await writePeople(rawDataKey, current, renameUser(list, String(request.from), String(request.to ?? '')));
        return {};
      }

      case 'deletePerson': {
        const { vault: current, rawDataKey } = await requireUnlocked();
        await writePeople(rawDataKey, current, removePerson(await people(rawDataKey, current), String(request.username ?? '')));
        return {};
      }

      case 'deleteAll': {
        const { vault: current, rawDataKey } = await requireRecentCheck();
        await writePeople(rawDataKey, current, []);
        return {};
      }

      case 'previewImport': {
        const { vault: current, rawDataKey } = await requireUnlocked();
        return { preview: previewCsv(String(request.text ?? ''), await people(rawDataKey, current)) };
      }

      case 'applyImport': {
        const { vault: current, rawDataKey } = await requireUnlocked();
        const fields = (Array.isArray(request.fields) ? request.fields : []) as DetailField[];
        const { people: next, result } = applyCsv(String(request.text ?? ''), await people(rawDataKey, current), fields);
        await writePeople(rawDataKey, current, next);
        return { result };
      }

      case 'importBackup': {
        const { vault: current, rawDataKey } = await requireUnlocked();
        const backup = parseBackup(String(request.text ?? ''));
        let incoming: Awaited<ReturnType<typeof openBackupWithFinance>>;
        try {
          incoming = await openBackupWithFinance(backup, toSecret(request.secret));
        } catch (error) {
          if (error instanceof WrongSecretError) {
            throw new RequestError('wrong-secret', WRONG_SECRET_MESSAGES[request.secret.type]);
          }
          throw error;
        }
        const { people: next, result } = await importResultFor(await people(rawDataKey, current), incoming.people);
        await writePeople(rawDataKey, current, next);
        // A backup from another admin of the branch brings the branch file key with it.
        await finance.mergeFinance(rawDataKey, incoming.finance);
        return { result };
      }

      case 'exportBackup': {
        const { vault: current, rawDataKey } = await requireRecentCheck();
        const stamp = new Date(now());
        const text = await makeBackup(rawDataKey, current.methods, await people(rawDataKey, current), stamp, await finance.financeOf(rawDataKey, current));
        await local.set({ [SETTINGS_KEY]: { ...(await settings()), lastBackupAt: stamp.toISOString() } });
        return { fileName: `zero-trust-translator-${stamp.toISOString().slice(0, 10)}.ztbackup`, text };
      }

      case 'addPasskey': {
        const { vault: current, rawDataKey } = await requireRecentCheck();
        const method = await newPasskeyMethod(rawDataKey, request.passkey);
        await writeVault({ ...current, methods: [...current.methods, method] });
        return {};
      }

      case 'setPassword': {
        const password = requirePassword(request.password);
        const { vault: current, rawDataKey } = await requireRecentCheck();
        const method = await makePasswordMethod(rawDataKey, password, new Date(now()));
        await writeVault({ ...current, methods: [...current.methods.filter((m) => m.type !== 'password'), method] });
        return {};
      }

      case 'removeMethod': {
        const { vault: current } = await requireRecentCheck();
        const method = current.methods.find((m) => m.id === request.id);
        if (!method || method.type === 'recovery') {
          throw new RequestError('not-found');
        }
        if (unlockingMethods(current.methods).length <= 1) {
          throw new RequestError('last-method');
        }
        await writeVault({ ...current, methods: current.methods.filter((m) => m.id !== method.id) });
        return {};
      }

      case 'newRecoveryCode': {
        const { vault: current, rawDataKey } = await requireRecentCheck();
        const code = makeRecoveryCode();
        const method = await makeRecoveryMethod(rawDataKey, code, new Date(now()));
        // The old code stops working: its wrapped key is gone from the vault.
        await writeVault({ ...current, methods: [...current.methods.filter((m) => m.type !== 'recovery'), method] });
        return { code };
      }

      case 'setSettings': {
        const next = { ...(await settings()) };
        if (request.autoLockMinutes !== undefined) {
          if (!AUTO_LOCK_CHOICES.includes(request.autoLockMinutes as AutoLockMinutes)) {
            throw new RequestError('invalid');
          }
          next.autoLockMinutes = request.autoLockMinutes as AutoLockMinutes;
        }
        if (request.lockWhenPcLocks !== undefined) {
          next.lockWhenPcLocks = request.lockWhenPcLocks === true;
        }
        await local.set({ [SETTINGS_KEY]: next });
        await applyIdleInterval();
        return { settings: next };
      }

      default:
        throw new RequestError('invalid');
    }
  }

  async function lookupNames(ids: unknown): Promise<object> {
    const current = await vault();
    if (!current) {
      return { phase: 'setup', names: {} };
    }
    const open = await unlocked();
    if (!open) {
      return { phase: 'locked', names: {} };
    }
    const wanted = new Set((Array.isArray(ids) ? ids : []).filter((id): id is string => typeof id === 'string').map(usernameKey));
    const names: Record<string, string> = {};
    // A marker matches a person by the username, or by the code: a
    // person with no username on the platform appears in the page
    // under the code the Translator minted for them.
    const rawDataKey = fromBase64(open.dataKey);
    for (const person of await people(rawDataKey, current)) {
      if (person.name === '') {
        continue;
      }
      for (const key of [usernameKey(person.username), person.code]) {
        if (key !== '' && wanted.has(key)) {
          names[key] = person.name;
        }
      }
    }
    // A finance file appears in the page under its file code: the marker shows the real file name.
    for (const [code, name] of Object.entries(await finance.fileNames(rawDataKey, current))) {
      if (wanted.has(code)) {
        names[code] = name;
      }
    }
    return { phase: 'unlocked', names };
  }

  /** The Translator window of `page` that is open now, or null. A tab of a browser window does not count. */
  async function openScreenWindow(page: ScreenPage | 'unlock.html'): Promise<{ tabId: number; windowId: number; url: string } | null> {
    const base = api.runtime.getURL(page);
    for (const context of await api.runtime.getContexts({ contextTypes: ['TAB'] })) {
      const url = context.documentUrl ?? '';
      if (url !== base && !url.startsWith(`${base}?`) && !url.startsWith(`${base}#`)) continue;
      const win = await api.windows.get(context.windowId).catch(() => null);
      if (win?.type === 'popup') return { tabId: context.tabId, windowId: context.windowId, url };
    }
    return null;
  }

  /**
   * Opens one Translator window per page: two requests for the same page in
   * a row, before the first finds or creates the window, wait their turn
   * instead of each finding no window open and each creating one
   * (RestoreMemberEngagement #4478, the toolbar button pressed twice fast).
   */
  const screenOpening = new Map<string, Promise<void>>();

  /**
   * Opens a Translator screen in a Translator window, never in a browser tab
   * (RestoreMemberEngagement #4478). Each page has one window. When the page
   * is open already, its window shows `path` and comes to the front, also
   * when the admin minimised it. A screen that is on show already keeps what
   * the admin typed. A hash asks for one screen of the page, and `restart`
   * asks for a new request: the page then loads again.
   */
  function openScreen(page: ScreenPage | 'unlock.html', path: string, restart = false): Promise<void> {
    const prior = screenOpening.get(page) ?? Promise.resolve();
    const next = prior.then(() => openScreenNow(page, path, restart));
    screenOpening.set(page, next.catch(() => undefined));
    return next;
  }

  async function openScreenNow(page: ScreenPage | 'unlock.html', path: string, restart: boolean): Promise<void> {
    const url = api.runtime.getURL(page + path);
    const open = await openScreenWindow(page);
    if (!open) {
      await api.windows.create({ url, type: 'popup', ...SCREEN_WINDOWS[page] });
      return;
    }
    if (open.url !== url) {
      // A change of hash alone is a navigation inside the page: the page's
      // `hashchange` listener loads it again. A reload here would start
      // before that navigation commits, and load the page with no hash.
      await api.tabs.update(open.tabId, { url });
    } else if (restart || url.includes('#')) {
      // The page reads its hash once, when it loads, then removes it.
      await api.tabs.reload(open.tabId);
    }
    await api.windows.update(open.windowId, { focused: true, state: 'normal' });
  }

  /**
   * Shows the admin the unlock screen. It runs only when the admin asks:
   * `zt:openUnlock`, sent when the admin clicks Unlock on the platform page
   * or on the locked badge. A locked `zt:listCodes` or `zt:encryptForSend`
   * opens nothing by itself: a window that opens with no click is jarring.
   * An open Translator window of the popup page comes to the front. Else the
   * toolbar popup opens over the page the admin is on. When Chrome cannot
   * open the toolbar popup (no focused browser window, or a Chrome older
   * than 127), the popup page opens in a Translator window.
   */
  async function openUnlockEntry(): Promise<void> {
    if (!(await openScreenWindow('popup.html'))) {
      try {
        if (api.action?.openPopup) {
          await api.action.openPopup();
          return;
        }
      } catch {
        // Falls through to the Translator window.
      }
    }
    await openScreen('popup.html', '');
  }

  /**
   * The codes table: the code, the username and whether the
   * phone is a valid UK mobile. No name, no phone, no address. Runs inside
   * `serialize()`: `smsPeople` can mint a code or clean up a conflict and
   * persist it, the same write a CSV import makes, so the read-modify-write
   * must queue behind every other storage change rather than race it.
   */
  function listCodes(): Promise<ListCodesResult> {
    return serialize(async () => {
      const current = await vault();
      const open = current ? await unlocked() : undefined;
      if (!current || !open) {
        return { refused: 'locked' };
      }
      const list = await smsPeople(fromBase64(open.dataKey), current);
      // A `ref-` username is a wipe reference, not a platform username
      //: it is the code, and the username is reported empty.
      // A donor is never texted: the codes table is for SMS only.
      return {
        codes: list.filter((p) => p.kind !== 'donor').map((p) => ({
          code: p.code,
          username: isRefCode(usernameKey(p.username)) ? '' : p.username,
          // False for a person NationBuilder consent bars from texts, as for a
          // person with no UK mobile: the page cannot pick them, and the batch
          // below leaves them out (src/consent.ts canText).
          hasValidMobile: canText(p),
        })),
      };
    });
  }

  interface PendingAllow {
    view: AllowRequestView;
    codes: string[];
    walledKey: WalledKey;
    windowId: number | undefined;
    resolve: (value: EncryptForSendResult) => void;
    reject: (error: unknown) => void;
  }

  /**
   * One entry per open Allow window. In-memory only: if the
   * service worker is evicted while a window is open, the window's own
   * `zt:getAllowRequest`/`zt:resolveAllow` calls find no entry and fail with
   * `not-found`, which the window shows as an error — the same outcome as
   * the admin closing the window, so the page's own timeout recovers either
   * way. `allow.ts` holds a port open for as long as it waits, which keeps
   * the worker alive for the ordinary case.
   */
  const pendingAllow = new Map<string, PendingAllow>();

  function endAllow(requestId: string): void {
    pendingAllow.delete(requestId);
  }

  /** The page's own wording for the operation, trimmed, or `null` when it is not a string of 1 to `MAX_SEND_OPERATION_LENGTH` characters. */
  function sendOperationWording(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const wording = value.trim();
    return wording.length > 0 && wording.length <= MAX_SEND_OPERATION_LENGTH ? wording : null;
  }

  function closeAllowWindow(entry: PendingAllow): void {
    if (entry.windowId !== undefined) {
      void api.windows.remove(entry.windowId).catch(() => undefined);
    }
  }

  /**
   * Builds what the Allow window will show, then opens it and returns a
   * promise that settles when the admin decides, or the window closes with
   * no decision. Only the build (`prepareAllow`) runs
   * inside `serialize()`: it can mint a code or clean up a conflict and
   * persist it, the same write a CSV import makes, so that read-modify-write
   * must queue behind every other storage change rather than race it. The
   * wait for the admin that follows is not a storage change, and serializing
   * it would stall every other request — getState, a lock, an import — for
   * as long as the window stays open, so it runs outside the queue.
   */
  async function startEncryptForSend(request: Extract<Request, { type: 'zt:encryptForSend' }>): Promise<EncryptForSendResult> {
    const prepared = await serialize(() => prepareAllow(request));
    if ('refused' in prepared) {
      // A locked list, an unknown origin or an invalid request leaves an open Allow window as it is.
      return prepared;
    }
    // One Allow window at a time (#4464): a new send replaces the open
    // window, and the older send is refused as denied. This runs in one
    // synchronous step with the open below, so two sends that arrive
    // together leave one window.
    for (const [id, open] of pendingAllow) {
      endAllow(id);
      closeAllowWindow(open);
      open.resolve({ refused: 'denied' });
    }
    return awaitAllow(crypto.randomUUID(), prepared);
  }

  /** Checks the request and builds what the Allow window shows. Runs inside `serialize()`. */
  async function prepareAllow(
    request: Extract<Request, { type: 'zt:encryptForSend' }>,
  ): Promise<{ refused: 'locked' } | { refused: 'unknown-origin' } | Pick<PendingAllow, 'view' | 'codes' | 'walledKey'>> {
    const current = await vault();
    const open = current ? await unlocked() : undefined;
    if (!current || !open) {
      return { refused: 'locked' };
    }
    const operation = sendOperationWording(request.operation);
    if (operation === null) {
      throw new RequestError('invalid');
    }
    const codes = Array.isArray(request.codes) ? request.codes.filter((c): c is string => typeof c === 'string') : [];
    if (codes.length === 0) {
      throw new RequestError('invalid', 'No codes were given to send to.');
    }
    const origin = String(request.origin ?? '');
    const walledKey = walledKeyFor(origin);
    if (!walledKey) {
      return { refused: 'unknown-origin' };
    }
    // The window shows how many of `codes` the batch will hold, never the
    // page's own claim: a page cannot inflate the count the admin sees. A
    // code the list does not hold, a code with no valid UK mobile and a code
    // whose NationBuilder consent bars texts are all left out, the same as
    // `encryptForSendOutcome`.
    const list = await smsPeople(fromBase64(open.dataKey), current);
    const byCode = new Map(list.map((p) => [p.code, p]));
    const matchedCount = codes.filter((code) => {
      const person = byCode.get(code);
      return person !== undefined && canText(person);
    }).length;
    const view: AllowRequestView = {
      operation,
      peopleCount: matchedCount,
      origin,
    };
    return { view, codes, walledKey };
  }

  /**
   * Opens the Allow window and settles when the admin decides or closes it.
   * A window whose send was replaced before its id arrived closes as soon as the id arrives.
   */
  function awaitAllow(requestId: string, entry: Pick<PendingAllow, 'view' | 'codes' | 'walledKey'>): Promise<EncryptForSendResult> {
    const { view, codes, walledKey } = entry;
    return new Promise<EncryptForSendResult>((resolve, reject) => {
      pendingAllow.set(requestId, { view, codes, walledKey, windowId: undefined, resolve, reject });
      api.windows
        .create({ url: api.runtime.getURL(`allow.html?requestId=${requestId}`), type: 'popup', width: 420, height: 560 })
        .then((win) => {
          const entry = pendingAllow.get(requestId);
          if (entry) {
            entry.windowId = win.id;
          } else if (win.id !== undefined) {
            void api.windows.remove(win.id).catch(() => undefined);
          }
        })
        .catch((error: unknown) => {
          endAllow(requestId);
          reject(error);
        });
    });
  }

  async function getAllowRequest(requestId: unknown): Promise<{ request: AllowRequestView }> {
    const entry = pendingAllow.get(String(requestId ?? ''));
    if (!entry) {
      throw new RequestError('not-found');
    }
    return { request: entry.view };
  }

  /**
   * The batch for one Allow decision. Runs inside `serialize()`: the one
   * place that opens the vault to build it, so it never reads a list an
   * import is mid-write on. The admin's Allow decision was made against
   * `entry.view.peopleCount` (built by `prepareAllow`, earlier in the same
   * `serialize()` queue); a storage change in between — an edit, an
   * import, a delete — run through the same queue can still change the
   * list before this read, so the match is counted again and the send is
   * refused, never made short of or different from what the admin saw.
   */
  async function encryptForSendOutcome(entry: PendingAllow, decision: unknown): Promise<EncryptForSendResult> {
    if (decision !== 'allow') {
      return { refused: 'denied' };
    }
    const open = await unlocked();
    if (!open) {
      return { refused: 'locked' };
    }
    const current = await requireVault();
    const byCode = new Map((await people(fromBase64(open.dataKey), current)).map((p) => [p.code, p]));
    const rows: SendRow[] = [];
    for (const code of entry.codes) {
      const person = byCode.get(code);
      const phone = person && canText(person) ? normaliseUkMobile(person.phone) : null;
      if (person && phone) {
        rows.push({ code, phone, firstName: person.firstName });
      }
    }
    if (rows.length !== entry.view.peopleCount) {
      return { refused: 'changed' };
    }
    return { batch: await encryptBatch(rows, entry.walledKey.publicKeySpki) };
  }

  /**
   * Answers the Allow window itself, and settles the original
   * `zt:encryptForSend` caller's pending promise. `entry.resolve` always
   * runs, even when building the batch throws, so that promise never hangs.
   */
  async function resolveAllow(requestId: unknown, decision: unknown): Promise<object> {
    const id = String(requestId ?? '');
    const entry = pendingAllow.get(id);
    if (!entry) {
      throw new RequestError('not-found');
    }
    endAllow(id);
    closeAllowWindow(entry);
    try {
      entry.resolve(await encryptForSendOutcome(entry, decision));
    } catch (error) {
      entry.reject(error);
      throw error;
    }
    return {};
  }

  /** A window closed with no `zt:resolveAllow`: the same outcome as Deny. The finance windows settle the same way. */
  function onWindowRemoved(windowId: number): void {
    for (const [id, entry] of pendingAllow) {
      if (entry.windowId === windowId) {
        endAllow(id);
        entry.resolve({ refused: 'denied' });
      }
    }
    finance.onWindowRemoved(windowId);
  }

  function fromExtensionPage(sender: MessageSender): boolean {
    return typeof sender.url === 'string' && sender.url.startsWith(api.runtime.getURL(''));
  }

  function failure(error: unknown): Failure {
    if (error instanceof RequestError) {
      return { ok: false, error: error.code, message: error.message };
    }
    if (error instanceof ListError) {
      return { ok: false, error: 'invalid', message: error.message };
    }
    if (error instanceof MissingIdColumnError) {
      return { ok: false, error: 'invalid', message: error.message };
    }
    if (error instanceof BackupFormatError) {
      return { ok: false, error: 'bad-file', message: error.message };
    }
    // Any other error (a secret that is not base64, a value of the wrong
    // type) still answers the page, so the page never waits for nothing.
    return { ok: false, error: 'invalid', message: MESSAGES.invalid };
  }

  async function handle(request: Request, sender: MessageSender): Promise<unknown> {
    if (sender.id !== api.runtime.id || !request || typeof request !== 'object') {
      return { ok: false, error: 'forbidden', message: MESSAGES.forbidden } satisfies Failure;
    }
    // A content script may ask for names, the codes table, and to encrypt a send batch.
    if (request.type === 'lookupNames') {
      try {
        return { ok: true, ...(await lookupNames(request.ids)) };
      } catch (error) {
        return failure(error);
      }
    }
    if (request.type === 'zt:listCodes') {
      try {
        return await listCodes();
      } catch (error) {
        return failure(error);
      }
    }
    if (request.type === 'zt:encryptForSend') {
      try {
        return await startEncryptForSend(request);
      } catch (error) {
        return failure(error);
      }
    }
    if (request.type === 'zt:openUnlock') {
      await openUnlockEntry();
      return { opened: true };
    }
    // The version and the update check answer while the list is locked too,
    // and carry nothing from the list (RestoreMemberEngagement #4445).
    if (request.type === 'zt:version') {
      return { version: api.runtime.getManifest().version } satisfies VersionResult;
    }
    if (request.type === 'zt:checkForUpdate') {
      return await checkForUpdate();
    }
    // The branch finance requests a content script relays from the page (background-finance.ts).
    const fromPage = finance.fromPage(request);
    if (fromPage) {
      try {
        return await fromPage;
      } catch (error) {
        return failure(error);
      }
    }
    if (!fromExtensionPage(sender)) {
      return { ok: false, error: 'forbidden', message: MESSAGES.forbidden } satisfies Failure;
    }
    // Only the finance windows and the popup send these.
    const fromExtension = finance.fromExtension(request);
    if (fromExtension) {
      try {
        return { ok: true, ...((await fromExtension) as object) };
      } catch (error) {
        return failure(error);
      }
    }
    if (request.type === 'openScreen') {
      if (!Object.hasOwn(SCREEN_HASHES, request.page) || !SCREEN_HASHES[request.page].includes(request.hash)) {
        return failure(new RequestError('invalid'));
      }
      try {
        await openScreen(request.page, request.hash ?? '');
        return { ok: true };
      } catch (error) {
        return failure(error);
      }
    }
    // Only the Allow window itself sends these.
    if (request.type === 'zt:getAllowRequest') {
      try {
        return { ok: true, ...(await getAllowRequest(request.requestId)) };
      } catch (error) {
        return failure(error);
      }
    }
    if (request.type === 'zt:resolveAllow') {
      try {
        return { ok: true, ...(await serialize(() => resolveAllow(request.requestId, request.decision))) };
      } catch (error) {
        return failure(error);
      }
    }
    try {
      return { ok: true, ...(await serialize(() => run(request))) };
    } catch (error) {
      return failure(error);
    }
  }

  async function onIdleState(idleState: string): Promise<void> {
    if (!(await unlocked())) {
      return;
    }
    const current = await settings();
    if (idleState === 'idle') {
      await lock('idle');
    } else if (idleState === 'locked' && current.lockWhenPcLocks) {
      await lock('pc-locked');
    } else if (idleState === 'locked') {
      // Chrome reports "locked", never "idle", while the PC is locked, so
      // the auto-lock time is counted from here and checked on return.
      await session.set({ [PC_LOCKED_AT_KEY]: now() });
    } else if (idleState === 'active') {
      const lockedAt = await read<number>(session, PC_LOCKED_AT_KEY);
      await session.remove(PC_LOCKED_AT_KEY);
      if (lockedAt !== undefined && now() - lockedAt >= current.autoLockMinutes * 60_000) {
        await lock('idle');
      }
    }
  }

  /**
   * A popup closes when Windows Hello or a security key dialog takes focus,
   * and the WebAuthn request dies with it. The popup holds this port open
   * while the dialog runs; if the port closes before the popup says the
   * request ended, the same request opens in `unlock.html` in a Translator
   * window, which keeps focus through the dialog. An open window of
   * `unlock.html` loads again, so the dialog starts again.
   */
  function onCeremonyPort(port: Port): void {
    if (finance.onPort(port)) {
      return;
    }
    if (port.name !== CEREMONY_PORT) {
      return;
    }
    let pending: { op: CeremonyOp; kind: PasskeyKind } | null = null;
    port.onMessage.addListener((message) => {
      const value = (message ?? {}) as Partial<{ op: CeremonyOp; kind: PasskeyKind; done: boolean }>;
      if (value.done === true) {
        pending = null;
      } else if (value.op && CEREMONY_OPS.includes(value.op) && (value.kind === 'platform' || value.kind === 'cross-platform')) {
        pending = { op: value.op, kind: value.kind };
      }
    });
    port.onDisconnect.addListener(() => {
      if (pending) {
        void openScreen('unlock.html', `?op=${pending.op}&kind=${pending.kind}`, true).catch(() => undefined);
      }
    });
  }

  async function start(): Promise<void> {
    await session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    await applyIdleInterval();
  }

  // Set when the page asked for an update and Chrome found one, so the
  // download finishing restarts the worker at once. With no ask, Chrome
  // installs a downloaded update itself when the worker next stops.
  let restartPending = false;

  function restartForUpdate(): void {
    if (!restartPending) {
      return;
    }
    restartPending = false;
    api.runtime.reload();
  }

  async function checkForUpdate(): Promise<CheckForUpdateResult> {
    let status: string;
    try {
      ({ status } = await api.runtime.requestUpdateCheck());
    } catch {
      return { result: 'no-update' };
    }
    if (status !== 'update_available') {
      // `no_update`, or `throttled` after too many checks: the page says
      // "No update is ready yet. Try again later." for both.
      return { result: 'no-update' };
    }
    restartPending = true;
    // After the delay, so `sendResponse` reaches the page before the worker stops.
    setTimeout(restartForUpdate, UPDATE_RELOAD_FALLBACK_MS);
    return { result: 'updating' };
  }

  function onUpdateAvailable(): void {
    setTimeout(restartForUpdate, 0);
  }

  /**
   * After an update Chrome does not put the new content script into the tabs
   * that are already open, so a page that asked for the update would get no
   * answer until it reloads. Put the content script back into every open tab
   * of the manifest matches. The old content script in the tab stays silent
   * (`content.ts`), so only the new one answers the page.
   */
  async function onInstalled(details: { reason: string }): Promise<void> {
    if (details.reason !== 'update') {
      return;
    }
    for (const script of api.runtime.getManifest().content_scripts ?? []) {
      const files = script.js ?? [];
      const matches = script.matches ?? [];
      if (files.length === 0 || matches.length === 0) {
        continue;
      }
      for (const tab of await api.tabs.query({ url: matches })) {
        if (tab.id === undefined) {
          continue;
        }
        try {
          await api.scripting.executeScript({ target: { tabId: tab.id }, files });
        } catch {
          // A tab Chrome does not let an extension reach (an error page): the next page load runs the script.
        }
      }
    }
  }

  return { handle, onIdleState, onCeremonyPort, onWindowRemoved, onUpdateAvailable, onInstalled, start };
}

/** Registers the listeners. Chrome needs them added on every start of the worker, at the top level. */
export function installBackground(api: ChromeApi): Background {
  const background = createBackground(api);
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    void background.handle(message as Request, sender).then(sendResponse);
    return true;
  });
  api.runtime.onConnect.addListener((port) => background.onCeremonyPort(port));
  api.idle.onStateChanged.addListener((idleState) => void background.onIdleState(idleState));
  api.windows.onRemoved.addListener((windowId) => background.onWindowRemoved(windowId));
  api.runtime.onUpdateAvailable.addListener(() => background.onUpdateAvailable());
  api.runtime.onInstalled.addListener((details) => void background.onInstalled(details));
  void background.start();
  return background;
}
