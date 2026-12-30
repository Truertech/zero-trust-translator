/**
 * The runtime messages between the extension pages, the content script and
 * the service worker. Only the service worker holds the data key;
 * every page asks it by message.
 */
import type { CsvPreview, ImportResult } from './import';
import type { DetailField, PersonRecord } from './types';
import type { FileKeyView } from './finance-crypto';
import type { FillField } from './fill-names';
import type { PasskeyKind } from './vault';

export type { FileKeyView };

export type Phase = 'setup' | 'locked' | 'unlocked';

export type LockReason = 'idle' | 'pc-locked' | 'manual';

export const AUTO_LOCK_CHOICES = [5, 15, 60, 240] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_CHOICES)[number];

/** A guarded action needs a check no older than this. */
export const CHECK_WINDOW_MS = 300_000;

/** How long a wrong-password lockout lasts, on the worker and in the popup's own countdown. */
export const PASSWORD_LOCKOUT_MS = 300_000;

export interface Settings {
  autoLockMinutes: AutoLockMinutes;
  lockWhenPcLocks: boolean;
  lastBackupAt: string | null;
}

/** A method as the pages see it: no salt, no wrapped key. */
export interface MethodView {
  id: string;
  type: 'password' | 'passkey' | 'recovery';
  createdAt: string;
  kind?: PasskeyKind;
  name?: string;
  credentialId?: string;
  prfSalt?: string;
  transports?: string[];
  lastUsedAt?: string | null;
  usedAt?: string | null;
}

export interface StateView {
  phase: Phase;
  version: string;
  methods: MethodView[];
  settings: Settings;
  lockReason: LockReason | null;
  passwordLockedUntil: number | null;
  lastCheckAt: number | null;
  now: number;
  peopleCount: number | null;
  setupRecoveryMade: boolean;
}

/** A secret as a page sends it. The `prf` output is base64. */
export type SecretMessage =
  | { type: 'password'; password: string }
  | { type: 'recovery'; code: string }
  | { type: 'passkey'; credentialId: string; prfOutput: string };

export interface PasskeyMessage {
  kind: PasskeyKind;
  name: string;
  credentialId: string;
  prfSalt: string;
  prfOutput: string;
  transports: string[];
}

/**
 * The longest operation wording a page may give `zt:encryptForSend`.
 * The Translator is a generic encryption step: the page that asks names its
 * own operation, such as "Send SMS messages", and the Allow window shows it.
 */
export const MAX_SEND_OPERATION_LENGTH = 80;

export type Request =
  | { type: 'getState' }
  | { type: 'setupAddPassword'; password: string }
  | { type: 'setupAddPasskey'; passkey: PasskeyMessage }
  | { type: 'setupMakeRecovery' }
  | { type: 'setupFinish'; saved: boolean }
  | { type: 'unlock'; secret: SecretMessage }
  | { type: 'check'; secret: SecretMessage }
  | { type: 'lock' }
  | { type: 'getPeople' }
  | { type: 'addPerson'; username: string; email: string }
  | { type: 'renameUser'; from: string; to: string }
  | { type: 'deletePerson'; username: string }
  | { type: 'deleteAll' }
  | { type: 'previewImport'; text: string }
  | { type: 'applyImport'; text: string; fields: DetailField[] }
  | { type: 'importBackup'; text: string; secret: SecretMessage }
  | { type: 'exportBackup' }
  | { type: 'addPasskey'; passkey: PasskeyMessage }
  | { type: 'setPassword'; password: string }
  | { type: 'removeMethod'; id: string }
  | { type: 'newRecoveryCode' }
  | { type: 'setSettings'; autoLockMinutes?: number; lockWhenPcLocks?: boolean }
  | { type: 'lookupNames'; ids: string[] }
  | { type: 'zt:listCodes' }
  | { type: 'zt:openUnlock' }
  | { type: 'zt:version' }
  | { type: 'zt:checkForUpdate' }
  | { type: 'zt:encryptForSend'; operation: string; codes: string[]; peopleCount: number; origin: string }
  | { type: 'zt:getAllowRequest'; requestId: string }
  | { type: 'zt:resolveAllow'; requestId: string; decision: 'allow' | 'deny' }
  // Branch finance (#4407). The page sends the first eight through the content script.
  | { type: 'zt:enterDonor'; origin: string; operation?: string }
  | { type: 'zt:pickDonor'; origin: string; operation?: string }
  | { type: 'zt:encryptFinanceFiles'; origin: string; operation: string; branchKey: FileKeyView | null; branchName: string; maxBytes: number }
  | { type: 'zt:openFinanceFile'; origin: string; fileName: string; keyId: string; iv: string; ciphertext: string }
  | { type: 'zt:startFinanceBulkExport'; origin: string; label: string; fileCount: number; fileBytes: number; csvCount: number }
  | { type: 'zt:financeBulkExportFile'; origin: string; fileName: string; keyId: string; iv: string; ciphertext: string }
  | { type: 'zt:financeBulkExportCsv'; origin: string; fileName: string; csv: string }
  | { type: 'zt:finishFinanceBulkExport'; origin: string; failedCount: number }
  // Only the finance windows send these.
  | { type: 'zt:getFinanceRequest'; requestId: string }
  | { type: 'zt:resolveDonor'; requestId: string; decision: 'save' | 'cancel'; name?: string; address?: string; electoralNumber?: string }
  | { type: 'zt:resolvePickDonor'; requestId: string; decision: 'pick' | 'cancel'; code?: string }
  | { type: 'zt:resolveFinanceEncrypt'; requestId: string; decision: 'encrypt' | 'cancel'; files?: WindowFile[] }
  | { type: 'zt:takeSavedFile'; requestId: string }
  | { type: 'zt:exportReady'; requestId: string; fill: boolean }
  | { type: 'zt:cancelExport'; requestId: string }
  // The popup and the finance windows.
  | { type: 'getFileKeys' }
  | { type: 'importKeyFile'; text: string; code: string }
  | { type: 'exportKeyFile'; keyId: string }
  | { type: 'openLocalFinanceFile'; text: string }
  | { type: 'previewFillCsv'; text: string }
  | { type: 'fillCsv'; text: string; fields: FillField[] }
  // The popup and the finance windows: opens a Translator screen in its one window (#4478).
  | { type: 'openScreen'; page: ScreenPage; hash?: ScreenHash };

/** A Translator page that opens in a Translator window when the admin clicks a button (#4478). */
export type ScreenPage = 'popup.html' | 'options.html';
/** The screen of the page: `#export` and `#import` of the popup page, `#password` of the options page. */
export type ScreenHash = '#export' | '#import' | '#password';
/**
 * The size of each Translator window (#4478): the toolbar popup size, and a
 * wider window for Security settings. The page fits the window to its own
 * size when it loads (`fitTranslatorWindow` in ui.ts).
 */
export const SCREEN_WINDOWS = {
  'popup.html': { width: 380, height: 600 },
  'unlock.html': { width: 380, height: 600 },
  'options.html': { width: 800, height: 700 },
} as const;

export type ErrorCode =
  | 'forbidden'
  | 'setup-needed'
  | 'not-in-setup'
  | 'locked'
  | 'check-needed'
  | 'wrong-secret'
  | 'password-locked-out'
  | 'invalid'
  | 'last-method'
  | 'not-found'
  | 'bad-file'
  | 'no-key';

export type Failure = { ok: false; error: ErrorCode; message: string };

export type Response<T = object> = ({ ok: true } & T) | Failure;

export interface PeopleResponse {
  people: PersonRecord[];
}

export interface PreviewResponse {
  preview: CsvPreview;
}

export interface ResultResponse {
  result: ImportResult;
}

export interface ExportResponse {
  fileName: string;
  text: string;
}

export interface CodeResponse {
  code: string;
}

export interface NamesResponse {
  phase: Phase;
  names: Record<string, string>;
}

/** One row of the codes table: no PII beyond whether the mobile is valid. */
export interface CodeView {
  code: string;
  username: string;
  hasValidMobile: boolean;
}

/**
 * The page-facing answer to `zt:listCodes`. A locked (or not yet set up)
 * list refuses rather than answering with no codes, so the page cannot
 * mistake "nothing to show yet" for "this list is empty".
 */
export type ListCodesResult = { codes: CodeView[] } | { refused: 'locked' };

/**
 * `zt:version`: the version in the manifest, so the web app can tell this
 * Translator is older than the page needs (RestoreMemberEngagement #4445).
 * Version 1.0.17 and older do not know this request and give no answer.
 */
export interface VersionResult {
  version: string;
}

/**
 * `zt:checkForUpdate`: `updating` when the Chrome Web Store has a newer
 * version, and the Translator restarts into it a few seconds later.
 * `no-update` when the store has none, or Chrome refused the check because
 * it was asked too often.
 */
export type CheckForUpdateResult = { result: 'updating' | 'no-update' };

/** One row of the batch the walled Lambda decrypts. */
export interface SendRow {
  code: string;
  phone: string;
  firstName: string;
}

/** What `encryptBatch` (`send-crypto.ts`) encrypts: the rows, a fresh one-time token and the time, so the walled Lambda can refuse a replayed batch. */
export interface SendBatchPlaintext {
  token: string;
  timestamp: string;
  rows: SendRow[];
}

/** The encrypted batch `zt:encryptForSend` answers with, after Allow. Nothing in clear. */
export interface SendBatch {
  wrappedKey: string;
  iv: string;
  ciphertext: string;
}

/**
 * The page-facing answer to `zt:encryptForSend`. Denied, closed with no
 * decision, a locked list and an origin with no pinned key all refuse
 * before anything is encrypted. `changed` means the list changed (an
 * edit, an import, a delete) while the Allow window was open, so the
 * count the admin saw no longer matches what would be sent — refused
 * rather than sent short of, or different from, what was shown. A send
 * that a newer send replaced (#4464) gets `denied`.
 */
export type EncryptForSendResult = { batch: SendBatch } | { refused: 'denied' | 'locked' | 'unknown-origin' | 'changed' };

/** What the Allow window shows, read by `zt:getAllowRequest`. */
export interface AllowRequestView {
  operation: string;
  peopleCount: number;
  origin: string;
}

export interface AllowRequestResponse {
  request: AllowRequestView;
}

/** The message the service worker sends to every tab after a lock, an unlock or a list change. */
export const REFRESH_MESSAGE = 'zt-refresh';

/** The port an extension page holds open while a Windows Hello or security key dialog runs. */
export const CEREMONY_PORT = 'zt-ceremony';

/** The port `allow.html` holds open for as long as its Allow/Deny decision is pending, so the service worker is not evicted mid-wait. */
export const ALLOW_PORT = 'zt-allow';

/** What a Windows Hello or security key dialog was for: unlock, a check, a setup method or a new method. */
export type CeremonyOp = 'unlock' | 'check' | 'setup' | 'add';

/** The message a page sends on the ceremony port: the dialog starts, or it ended. */
export type CeremonyMessage = { op: CeremonyOp; kind: PasskeyKind } | { done: true };

/** Sends one request to the service worker. */
export function send<T = object>(request: Request): Promise<Response<T>> {
  return chrome.runtime.sendMessage(request) as Promise<Response<T>>;
}

// ---------------------------------------------------------------- branch finance (#4407)

/** A file the encrypt window read from its own file picker. `data` is base64. */
export interface WindowFile {
  name: string;
  type: string;
  data: string;
}

/**
 * Why the Translator gave the page nothing for a finance request. `no-key`
 * means this computer does not hold the branch file key the page named.
 * `busy` means the export window is writing files. A request that a newer
 * request replaced, or took the open window from (#4464), gets `denied`.
 */
export type FinanceRefusal = 'denied' | 'locked' | 'busy' | 'no-key';

/** One encrypted file, as the page uploads it. `fileName` is the file code: the real name is inside the ciphertext. */
export interface FinanceFileCiphertext {
  fileName: string;
  keyId: string;
  iv: string;
  ciphertext: string;
  size: number;
}

export type EnterDonorResult = { code: string } | { refused: FinanceRefusal };

/** The answer to `zt:pickDonor`: the code of the donor the admin picked from the list. Never the name. */
export type PickDonorResult = { code: string } | { refused: FinanceRefusal };

/** One saved donor, as the pick window lists it. */
export interface DonorChoice {
  code: string;
  name: string;
}

/** `newKey` is set when this request made the branch's first key: the page registers its id and fingerprint. */
export type EncryptFinanceFilesResult = { files: FinanceFileCiphertext[]; newKey?: FileKeyView } | { refused: FinanceRefusal };

export type FinanceSavedResult = { saved: true } | { refused: FinanceRefusal };

export type StartFinanceBulkExportResult = { ready: true } | { refused: FinanceRefusal };

/** The branch file key a window shows, with no key bytes. */
export interface FileKeyInfo extends FileKeyView {
  branchName: string;
  addedAt: string;
  /** True when a backup was exported after this key came onto this computer. */
  inBackup: boolean;
}

/** What a finance window shows, read by `zt:getFinanceRequest`. */
export type FinanceRequestView =
  | { kind: 'donor'; origin: string; operation: string }
  | { kind: 'pickDonor'; origin: string; operation: string; donors: DonorChoice[] }
  | {
      kind: 'encrypt';
      origin: string;
      operation: string;
      branchName: string;
      /** The key the platform holds for the branch, or null when the branch has none yet. */
      branchKey: FileKeyView | null;
      /** This computer's copy of `branchKey`, or null when it has none. */
      heldKey: FileKeyInfo | null;
      maxBytes: number;
      lastBackupAt: string | null;
    }
  | { kind: 'export'; origin: string; label: string; fileCount: number; fileBytes: number; csvCount: number };

/** What the export window is told through its port while the page streams the files. */
export type ExportPortMessage =
  | { id: string; kind: 'file'; name: string; data: string }
  | { id: string; kind: 'done'; fileCount: number; csvCount: number; failedCount: number; filled: boolean };

/** The port the export window holds open. Its name is `EXPORT_PORT_PREFIX` and the request id. */
export const EXPORT_PORT_PREFIX = 'zt-export:';

/** The port the donor and encrypt windows hold open while they wait for the admin. */
export const FINANCE_PORT = 'zt-finance';

/** The longest operation wording a page may give `zt:encryptFinanceFiles`. */
export const MAX_FINANCE_OPERATION_LENGTH = 80;

/** The largest file the encrypt window takes when the page names no limit. */
export const DEFAULT_FINANCE_MAX_BYTES = 10 * 1024 * 1024;

/** The days after the last backup when the popup starts to show the backup reminder (board Z7). */
export const BACKUP_REMINDER_DAYS = 14;
