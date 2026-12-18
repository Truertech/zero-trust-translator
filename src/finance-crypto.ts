/**
 * Branch finance (RestoreMemberEngagement #4407, ADR 0252): the one branch
 * file key, the encrypted receipt format, the donor and file codes, and the
 * key file. WebCrypto only.
 *
 * A branch has ONE file key: a random 256-bit AES-GCM key. The platform
 * stores its `keyId` and `fingerprint` only, never the key. The key lives in
 * the vault (`FinanceData`, sealed under the data key) and in every
 * `.ztbackup`, so any admin who holds the branch's backup, or its key file,
 * can open every receipt. The Translator has no roles: the platform's role
 * checks decide who can fetch a ciphertext.
 *
 * One encrypted file is AES-256-GCM over
 *
 *   [4-byte big-endian header length][header JSON, UTF-8][file bytes]
 *
 * with a fresh 96-bit IV, and the `keyId` as additional data. The header
 * holds the real file name and its type, so the file name is encrypted too:
 * the platform stores a file code such as `F-7K2M9QX4` as the name.
 */
import { fromBase64, makeRecoveryCode, makeRecoveryMethod, openRecoveryMethod, randomBytes, toBase64, type Bytes, type RecoveryMethod } from './vault';

/** Crockford base32 without I, L, O and U: no two characters look alike. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function randomCode(prefix: string, length: number): string {
  let out = prefix;
  for (const byte of randomBytes(length)) out += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return out;
}

/** A donor code such as `D-4M8QX` (boards Z1, Z3). */
export function newDonorCode(): string {
  return randomCode('D-', 5);
}

/** The pattern of a donor code, any case. */
export const DONOR_CODE_PATTERN = /^D-[0-9A-Z]{5}$/i;

export function isDonorCode(value: string): boolean {
  return DONOR_CODE_PATTERN.test(value.trim());
}

/** The name the platform stores for an encrypted file, such as `F-7K2M9QX4`. */
export function newFileCode(): string {
  return randomCode('F-', 8);
}

/** The id the platform stores for a branch file key, such as `K-7Q2M9X`. */
export function newKeyId(): string {
  return randomCode('K-', 6);
}

/** One branch file key, as the vault holds it. */
export interface FileKeyRecord {
  keyId: string;
  /** The raw 32 bytes, base64. */
  key: string;
  fingerprint: string;
  /** The branch the page named when the key was made or first used. `''` when no page named one. */
  branchName: string;
  /** When this key came onto this computer: made here, or imported. */
  addedAt: string;
}

/** What the vault holds for branch finance, sealed under the data key. */
export interface FinanceData {
  keys: FileKeyRecord[];
  /** File code (lower case) to the real file name, so a marker on the page can show the name. */
  fileNames: Record<string, string>;
}

export function emptyFinanceData(): FinanceData {
  return { keys: [], fileNames: {} };
}

/** The key id and fingerprint only: what the page and the platform may see. */
export interface FileKeyView {
  keyId: string;
  fingerprint: string;
}

/** `7F3A-92C1`: the first 4 bytes of the SHA-256 of the raw key, in hex. */
export async function fingerprintOf(rawKey: Bytes): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', rawKey));
  const hex = [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

export async function makeFileKey(branchName: string, now: Date): Promise<FileKeyRecord> {
  const raw = randomBytes(32);
  return { keyId: newKeyId(), key: toBase64(raw), fingerprint: await fingerprintOf(raw), branchName, addedAt: now.toISOString() };
}

function importKey(rawBase64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', fromBase64(rawBase64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function utf8(text: string): Bytes {
  return new TextEncoder().encode(text) as Bytes;
}

/** A plain file, before encryption or after decryption. */
export interface PlainFinanceFile {
  name: string;
  type: string;
  data: Bytes;
}

export interface FinanceFileEnvelope {
  keyId: string;
  iv: string;
  ciphertext: string;
}

/** Thrown when a ciphertext does not open with the key: a different key, or changed bytes. */
export class FinanceFileError extends Error {
  constructor(message = 'This file does not open with the branch file key.') {
    super(message);
    this.name = 'FinanceFileError';
  }
}

export async function encryptFinanceFile(key: FileKeyRecord, file: PlainFinanceFile): Promise<FinanceFileEnvelope> {
  const header = utf8(JSON.stringify({ name: file.name, type: file.type }));
  const plain = new Uint8Array(4 + header.length + file.data.length);
  new DataView(plain.buffer).setUint32(0, header.length);
  plain.set(header, 4);
  plain.set(file.data, 4 + header.length);
  const iv = randomBytes(12);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(key.keyId) }, await importKey(key.key), plain),
  );
  return { keyId: key.keyId, iv: toBase64(iv), ciphertext: toBase64(ciphertext) };
}

export async function decryptFinanceFile(key: FileKeyRecord, envelope: Pick<FinanceFileEnvelope, 'iv' | 'ciphertext'>): Promise<PlainFinanceFile> {
  let plain: Bytes;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(envelope.iv), additionalData: utf8(key.keyId) },
        await importKey(key.key),
        fromBase64(envelope.ciphertext),
      ),
    );
  } catch {
    throw new FinanceFileError();
  }
  if (plain.length < 4) throw new FinanceFileError();
  const headerLength = new DataView(plain.buffer, plain.byteOffset).getUint32(0);
  if (4 + headerLength > plain.length) throw new FinanceFileError();
  let header: { name?: unknown; type?: unknown };
  try {
    header = JSON.parse(new TextDecoder().decode(plain.slice(4, 4 + headerLength))) as typeof header;
  } catch {
    throw new FinanceFileError();
  }
  return {
    name: safeFileName(typeof header.name === 'string' ? header.name : ''),
    type: typeof header.type === 'string' ? header.type : '',
    data: plain.slice(4 + headerLength),
  };
}

/** A file name that is safe to write in a folder: no path, no control character, never empty. */
export function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 200);
  return cleaned || 'file';
}

/**
 * The `.ztkey` file: one branch file key, wrapped under a fresh key file
 * code the admin is shown once and gives to the other admin separately.
 * Neither the key nor the code is in the file in clear.
 */
export interface KeyFile {
  format: 'zt-file-key';
  version: 1;
  keyId: string;
  fingerprint: string;
  branchName: string;
  createdAt: string;
  wrap: RecoveryMethod;
}

export class KeyFileFormatError extends Error {
  constructor() {
    super('This file is not a Zero Trust branch file key.');
    this.name = 'KeyFileFormatError';
  }
}

export async function makeKeyFile(key: FileKeyRecord, now: Date): Promise<{ code: string; text: string }> {
  const code = makeRecoveryCode();
  const file: KeyFile = {
    format: 'zt-file-key',
    version: 1,
    keyId: key.keyId,
    fingerprint: key.fingerprint,
    branchName: key.branchName,
    createdAt: now.toISOString(),
    wrap: await makeRecoveryMethod(fromBase64(key.key), code, now),
  };
  return { code, text: JSON.stringify(file, null, 2) + '\n' };
}

export function parseKeyFile(text: string): KeyFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new KeyFileFormatError();
  }
  const file = value as Partial<KeyFile> | null;
  if (!file || file.format !== 'zt-file-key' || file.version !== 1 || typeof file.keyId !== 'string' || typeof file.fingerprint !== 'string' || !file.wrap) {
    throw new KeyFileFormatError();
  }
  return { ...file, branchName: typeof file.branchName === 'string' ? file.branchName : '' } as KeyFile;
}

/** Opens a key file with its code. Throws `WrongSecretError` for a wrong code, `KeyFileFormatError` for a changed file. */
export async function openKeyFile(file: KeyFile, code: string, now: Date): Promise<FileKeyRecord> {
  const raw = await openRecoveryMethod(file.wrap, code);
  if ((await fingerprintOf(raw)) !== file.fingerprint) {
    throw new KeyFileFormatError();
  }
  return { keyId: file.keyId, key: toBase64(raw), fingerprint: file.fingerprint, branchName: file.branchName, addedAt: now.toISOString() };
}

/** Adds keys this computer does not hold yet. A key id already held keeps its record. */
export function mergeFinanceData(current: FinanceData, incoming: FinanceData): FinanceData {
  const held = new Set(current.keys.map((k) => k.keyId));
  return {
    keys: [...current.keys, ...incoming.keys.filter((k) => !held.has(k.keyId))],
    fileNames: { ...incoming.fileNames, ...current.fileNames },
  };
}
