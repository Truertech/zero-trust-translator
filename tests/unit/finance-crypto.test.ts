/** The branch file key, the encrypted file format and the key file (`src/finance-crypto.ts`, RestoreMemberEngagement #4407). */
import { describe, expect, it } from 'vitest';
import {
  FinanceFileError,
  KeyFileFormatError,
  decryptFinanceFile,
  encryptFinanceFile,
  fingerprintOf,
  isDonorCode,
  makeFileKey,
  makeKeyFile,
  mergeFinanceData,
  newDonorCode,
  newFileCode,
  newKeyId,
  openKeyFile,
  parseKeyFile,
  safeFileName,
} from '../../src/finance-crypto';
import { WrongSecretError, fromBase64, toBase64 } from '../../src/vault';

const NOW = new Date(Date.UTC(2026, 11, 18, 10, 0, 0));
const bytes = (text: string) => new TextEncoder().encode(text);

describe('codes', () => {
  it('a donor code is D- and 5 Crockford characters, and isDonorCode reads any case', () => {
    for (let i = 0; i < 50; i += 1) {
      const code = newDonorCode();
      expect(code).toMatch(/^D-[0-9A-HJKMNP-TV-Z]{5}$/);
      expect(isDonorCode(code.toLowerCase())).toBe(true);
    }
    expect(isDonorCode(' D-4M8QX ')).toBe(true);
    expect(isDonorCode('D-4M8Q')).toBe(false);
    expect(isDonorCode('ref-abcdefgh')).toBe(false);
  });

  it('a file code is F- and 8 characters, a key id is K- and 6', () => {
    expect(newFileCode()).toMatch(/^F-[0-9A-Z]{8}$/);
    expect(newKeyId()).toMatch(/^K-[0-9A-Z]{6}$/);
  });
});

describe('the branch file key', () => {
  it('the fingerprint is the first 4 bytes of the SHA-256, in upper-case hex, split by a hyphen', async () => {
    const raw = new Uint8Array(32);
    // SHA-256 of 32 zero bytes starts 66687aad.
    expect(await fingerprintOf(raw)).toBe('6668-7AAD');
  });

  it('a new key holds 32 random bytes, its fingerprint, the branch name and when it was added', async () => {
    const key = await makeFileKey('Canterbury', NOW);
    expect(fromBase64(key.key)).toHaveLength(32);
    expect(key.fingerprint).toBe(await fingerprintOf(fromBase64(key.key)));
    expect(key).toMatchObject({ branchName: 'Canterbury', addedAt: NOW.toISOString() });
  });
});

describe('an encrypted file', () => {
  it('opens with the same key, with its real name and type, and the ciphertext holds neither', async () => {
    const key = await makeFileKey('Canterbury', NOW);
    const envelope = await encryptFinanceFile(key, { name: 'receipt-tesco.pdf', type: 'application/pdf', data: bytes('%PDF-1.7 receipt') });
    expect(envelope.keyId).toBe(key.keyId);
    expect(atob(envelope.ciphertext)).not.toContain('receipt-tesco');
    const plain = await decryptFinanceFile(key, envelope);
    expect(plain.name).toBe('receipt-tesco.pdf');
    expect(plain.type).toBe('application/pdf');
    expect(new TextDecoder().decode(plain.data)).toBe('%PDF-1.7 receipt');
  });

  it('a different key, a changed byte or a different key id does not open it', async () => {
    const key = await makeFileKey('', NOW);
    const other = await makeFileKey('', NOW);
    const envelope = await encryptFinanceFile(key, { name: 'a.txt', type: '', data: bytes('x') });
    await expect(decryptFinanceFile(other, envelope)).rejects.toBeInstanceOf(FinanceFileError);
    const changed = fromBase64(envelope.ciphertext);
    changed[0] = changed[0]! ^ 1;
    await expect(decryptFinanceFile(key, { iv: envelope.iv, ciphertext: toBase64(changed) })).rejects.toBeInstanceOf(FinanceFileError);
    await expect(decryptFinanceFile({ ...key, keyId: 'K-OTHER1' }, envelope)).rejects.toBeInstanceOf(FinanceFileError);
  });

  it('a name with a path or a control character is saved as a plain file name', async () => {
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('a\u0000b:c?.pdf')).toBe('a_b_c_.pdf');
    expect(safeFileName('...')).toBe('file');
    expect(safeFileName('x'.repeat(300))).toHaveLength(200);
  });
});

describe('the key file', () => {
  it('opens with its code and gives back the same key; the file holds neither the key nor the code', async () => {
    const key = await makeFileKey('Canterbury', NOW);
    const { code, text } = await makeKeyFile(key, NOW);
    expect(text).not.toContain(key.key);
    expect(text).not.toContain(code);
    const later = new Date(NOW.getTime() + 60_000);
    const opened = await openKeyFile(parseKeyFile(text), code, later);
    expect(opened).toEqual({ ...key, addedAt: later.toISOString() });
  });

  it('a wrong code is WrongSecretError', async () => {
    const key = await makeFileKey('', NOW);
    const { text } = await makeKeyFile(key, NOW);
    const otherCode = (await makeKeyFile(key, NOW)).code;
    await expect(openKeyFile(parseKeyFile(text), otherCode, NOW)).rejects.toBeInstanceOf(WrongSecretError);
  });

  it('a file whose fingerprint was changed is refused', async () => {
    const key = await makeFileKey('', NOW);
    const { code, text } = await makeKeyFile(key, NOW);
    const file = { ...parseKeyFile(text), fingerprint: '0000-0000' };
    await expect(openKeyFile(file, code, NOW)).rejects.toBeInstanceOf(KeyFileFormatError);
  });

  it.each([['not json'], ['{}'], [JSON.stringify({ format: 'zt-backup', version: 1 })], [JSON.stringify({ format: 'zt-file-key', version: 2, keyId: 'K', fingerprint: 'F', wrap: {} })]])(
    'a file that is not a key file is refused: %s',
    (text) => {
      expect(() => parseKeyFile(text)).toThrow(KeyFileFormatError);
    },
  );
});

describe('mergeFinanceData', () => {
  it('adds the keys and file names this computer does not hold, and keeps its own record of a key it holds', async () => {
    const held = await makeFileKey('Mine', NOW);
    const incomingCopy = { ...held, branchName: 'Theirs' };
    const fresh = await makeFileKey('New', NOW);
    const merged = mergeFinanceData({ keys: [held], fileNames: { 'f-aaaaaaaa': 'mine.pdf' } }, { keys: [incomingCopy, fresh], fileNames: { 'f-aaaaaaaa': 'theirs.pdf', 'f-bbbbbbbb': 'b.pdf' } });
    expect(merged.keys).toEqual([held, fresh]);
    expect(merged.fileNames).toEqual({ 'f-aaaaaaaa': 'mine.pdf', 'f-bbbbbbbb': 'b.pdf' });
  });
});
