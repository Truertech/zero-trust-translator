/**
 * `zt:listCodes` and `zt:encryptForSend`: the codes table
 * and the Allow window. `tests/e2e/translator.spec.ts` drives
 * the real Allow window; this file is the service worker logic underneath
 * it, with a fake `chrome.windows` standing in for the real one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackground, UNLOCKED_KEY, VAULT_KEY, type Background, type MessageSender } from '../../src/background';
import type { PersonRecord } from '../../src/types';
import { fromBase64, openList, sealList } from '../../src/vault';
import type { AllowRequestView, CodeView, EncryptForSendResult, ListCodesResult, Request, SendBatch } from '../../src/messages';
import { CONTENT_SENDER, EXTENSION_ID, EXTENSION_ORIGIN, FakeChrome, PAGE_SENDER } from './fake-chrome';

const T0 = Date.UTC(2026, 10, 10, 9, 0, 0);
const SLOW = 30_000;

const ALLOW_SENDER: MessageSender = { id: EXTENSION_ID, url: `${EXTENSION_ORIGIN}allow.html?requestId=x` };
const PAGE_ORIGIN = 'https://app.example.org';

/**
 * A real RSA keypair stands in for the walled Lambda's pinned key
 * (the real one is not published yet; `walled-keys.ts` pins none until then).
 * The private half lets the `zt:encryptForSend` tests decrypt what they
 * get back, the same as the walled Lambda would.
 */
const walledKeyPair = await crypto.subtle.generateKey(
  { name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
  true,
  ['encrypt', 'decrypt'],
);
const walledPublicKeySpki = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', walledKeyPair.publicKey))));

vi.mock('../../src/walled-keys', () => ({
  walledKeyFor: (origin: string) => (origin === PAGE_ORIGIN ? { keyId: 'test-dev', publicKeySpki: walledPublicKeySpki } : undefined),
}));

function b64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

/** Decrypts a `SendBatch` the same way the walled Lambda would, with its private key. */
async function decryptBatch(batch: SendBatch): Promise<{ token: string; timestamp: string; rows: { code: string; phone: string; firstName: string }[] }> {
  const rawAesKey = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, walledKeyPair.privateKey, b64ToBytes(batch.wrappedKey));
  const aesKey = await crypto.subtle.importKey('raw', rawAesKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(batch.iv) }, aesKey, b64ToBytes(batch.ciphertext));
  return JSON.parse(new TextDecoder().decode(plaintext));
}

/** `username, kind, email, first name, last name, phone, address, postcode`: 2 UK mobiles, 1 with none. */
const PEOPLE_CSV = [
  'username,kind,email,first name,last name,phone,address,postcode',
  'Macc1,member,jane@example.org,Jane,Example,07700 900123,1 High Street,AB1 2CD',
  'Macc2,member,bob@example.org,Bob,Stone,07700 900456,2 Low Road,ZZ1 1ZZ',
  'Macc3,member,sam@example.org,Sam,Taylor,,,',
].join('\n');

interface World {
  chrome: FakeChrome;
  bg: Background;
  clock: { t: number };
  send<T = unknown>(request: unknown, sender?: MessageSender): Promise<T>;
}

function world(): World {
  const chrome = new FakeChrome();
  const clock = { t: T0 };
  const bg = createBackground(chrome.api, () => clock.t);
  return { chrome, bg, clock, send: (request, sender = PAGE_SENDER) => bg.handle(request as Request, sender) as Promise<any> };
}

function expectOk(response: unknown): any {
  expect(response).toMatchObject({ ok: true });
  return response;
}

/** A vault with a password and the 3 people of `PEOPLE_CSV`, unlocked. */
async function setUp(w: World): Promise<void> {
  expectOk(await w.send({ type: 'setupAddPassword', password: 'violet harbour lantern 47' }));
  const { code } = expectOk(await w.send({ type: 'setupMakeRecovery' }));
  expectOk(await w.send({ type: 'setupFinish', saved: true }));
  expectOk(await w.send({ type: 'applyImport', text: PEOPLE_CSV, fields: [] }));
  void code;
}

async function lock(w: World): Promise<void> {
  expectOk(await w.send({ type: 'lock' }));
}

function codesOf(result: ListCodesResult): CodeView[] {
  if (!('codes' in result)) {
    throw new Error(`expected codes, got ${JSON.stringify(result)}`);
  }
  return result.codes;
}

function byUsername(codes: CodeView[], username: string): CodeView {
  const found = codes.find((c) => c.username === username);
  if (!found) {
    throw new Error(`no code for ${username}`);
  }
  return found;
}

describe('zt:listCodes', () => {
  let w: World;

  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  it('lists codes without PII', async () => {
    const result = await w.send<ListCodesResult>({ type: 'zt:listCodes' });
    const codes = codesOf(result);
    expect(codes).toHaveLength(3);
    expect(byUsername(codes, 'Macc1')).toMatchObject({ hasValidMobile: true });
    expect(byUsername(codes, 'Macc2')).toMatchObject({ hasValidMobile: true });
    expect(byUsername(codes, 'Macc3')).toMatchObject({ hasValidMobile: false });
    for (const code of codes) {
      expect(code.code).toMatch(/^ref-[a-z0-9]{8}$/);
    }
    const text = JSON.stringify(result);
    for (const pii of ['Jane', 'Example', 'jane@example.org', '07700', 'High Street', 'AB1 2CD']) {
      expect(text).not.toContain(pii);
    }
  });

  it('gives the same code on a later call, from a legacy record or a fresh one', async () => {
    const first = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const second = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    expect(second.map((c) => c.code).sort()).toEqual(first.map((c) => c.code).sort());
  });

  it('survives a restart: the same codes come back from a fresh worker over the same storage', async () => {
    const before = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const restarted = createBackground(FakeChrome.from(w.chrome.snapshot()).api, () => w.clock.t);
    const after = codesOf((await restarted.handle({ type: 'zt:listCodes' }, PAGE_SENDER)) as ListCodesResult);
    expect(after.map((c) => c.code).sort()).toEqual(before.map((c) => c.code).sort());
  });

  it('refuses while the list is locked, and opens nothing by itself', async () => {
    await lock(w);
    const result = await w.send<ListCodesResult>({ type: 'zt:listCodes' });
    expect(result).toEqual({ refused: 'locked' });
    expect(w.chrome.popupsOpened).toBe(0);
    expect(w.chrome.windowsCreated).toEqual([]);
  });

  it('zt:openUnlock opens the toolbar popup over the page', async () => {
    await lock(w);
    expect(await w.send({ type: 'zt:openUnlock' })).toEqual({ opened: true });
    expect(w.chrome.popupsOpened).toBe(1);
    expect(w.chrome.windowsCreated).toEqual([]);
  });

  const POPUP_WINDOW = { url: `${EXTENSION_ORIGIN}popup.html`, type: 'popup', width: 380, height: 600 };

  it('zt:openUnlock opens the popup page in a Translator window, not a tab, when Chrome cannot open the toolbar popup (#4478)', async () => {
    w.chrome.popupFails = true;
    expect(await w.send({ type: 'zt:openUnlock' })).toEqual({ opened: true });
    expect(w.chrome.popupsOpened).toBe(0);
    expect(w.chrome.windowsCreated).toEqual([POPUP_WINDOW]);
  });

  it('zt:openUnlock opens the popup page in a Translator window on a Chrome with no action.openPopup (#4478)', async () => {
    delete (w.chrome.api.action as { openPopup?: unknown }).openPopup;
    expect(await w.send({ type: 'zt:openUnlock' })).toEqual({ opened: true });
    expect(w.chrome.windowsCreated).toEqual([POPUP_WINDOW]);
  });

  it('zt:openUnlock pressed again brings the open Translator window to the front, and opens no second window and no toolbar popup (#4478)', async () => {
    w.chrome.popupFails = true;
    await w.send({ type: 'zt:openUnlock' });
    w.chrome.popupFails = false;
    expect(await w.send({ type: 'zt:openUnlock' })).toEqual({ opened: true });
    expect(w.chrome.windowsCreated).toEqual([POPUP_WINDOW]);
    expect(w.chrome.popupsOpened).toBe(0);
    expect(w.chrome.tabsUpdated).toEqual([]);
    expect(w.chrome.tabsReloaded).toEqual([]);
    expect(w.chrome.windowsUpdated).toEqual([{ windowId: 1, updateInfo: { focused: true, state: 'normal' } }]);
  });

  it('zt:openUnlock does not count the popup page in a browser tab as a Translator window (#4478)', async () => {
    w.chrome.windowTypes.set(7, 'normal');
    w.chrome.contexts.push({ tabId: 70, windowId: 7, documentUrl: `${EXTENSION_ORIGIN}popup.html` });
    expect(await w.send({ type: 'zt:openUnlock' })).toEqual({ opened: true });
    expect(w.chrome.popupsOpened).toBe(1);
    expect(w.chrome.windowsUpdated).toEqual([]);
  });

  it('answers a content script the same as the popup: `zt:listCodes` bypasses the extension-page check', async () => {
    const result = await w.send<ListCodesResult>({ type: 'zt:listCodes' }, CONTENT_SENDER);
    expect(codesOf(result)).toHaveLength(3);
  });
});

describe('zt:encryptForSend', () => {
  let w: World;

  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  async function codesFor(usernames: string[]): Promise<string[]> {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    return usernames.map((u) => byUsername(codes, u).code);
  }

  it('refuses an origin with no pinned key, and opens no Allow window', async () => {
    const [macc1] = await codesFor(['Macc1']);
    const result = await w.send<EncryptForSendResult>({
      type: 'zt:encryptForSend',
      operation: 'Send SMS messages',
      codes: [macc1!],
      peopleCount: 1,
      origin: 'https://unknown.example.org',
    });
    expect(result).toEqual({ refused: 'unknown-origin' });
    expect(w.chrome.windowsCreated).toHaveLength(0);
  });

  it('refuses while the list is locked, and opens no Allow window', async () => {
    await lock(w);
    const result = await w.send<EncryptForSendResult>({
      type: 'zt:encryptForSend',
      operation: 'Send SMS messages',
      codes: ['ref-anything1'],
      peopleCount: 1,
      origin: PAGE_ORIGIN,
    });
    expect(result).toEqual({ refused: 'locked' });
    expect(w.chrome.windowsCreated).toHaveLength(0);
    expect(w.chrome.popupsOpened).toBe(0);
  });

  it('shows the Allow window the count of codes the list holds, not the count the page claims', async () => {
    const [macc1, macc2] = await codesFor(['Macc1', 'Macc2']);
    const pending = w.send<EncryptForSendResult>({
      type: 'zt:encryptForSend',
      operation: '  Send SMS messages  ',
      codes: [macc1!, macc2!, 'ref-not-a-real-code'],
      peopleCount: 999,
      origin: PAGE_ORIGIN,
    });
    await vi.waitFor(() => expect(w.chrome.windowsCreated).toHaveLength(1));
    const requestId = new URL(w.chrome.windowsCreated[0]!.url).searchParams.get('requestId')!;
    const { request } = expectOk(await w.send({ type: 'zt:getAllowRequest', requestId }, ALLOW_SENDER)) as { request: AllowRequestView };
    expect(request).toMatchObject({ operation: 'Send SMS messages', peopleCount: 2, origin: PAGE_ORIGIN });

    expectOk(await w.send({ type: 'zt:resolveAllow', requestId, decision: 'deny' }, ALLOW_SENDER));
    expect(await pending).toEqual({ refused: 'denied' });
  });

  it('on Allow, encrypts a batch of the matched rows and nothing in clear, and closes the window', async () => {
    const [macc1, macc2] = await codesFor(['Macc1', 'Macc2']);
    const pending = w.send<EncryptForSendResult>({
      type: 'zt:encryptForSend',
      operation: 'Send SMS event invites',
      codes: [macc1!, macc2!],
      peopleCount: 2,
      origin: PAGE_ORIGIN,
    });
    await vi.waitFor(() => expect(w.chrome.windowsCreated).toHaveLength(1));
    const windowId = 1;
    const requestId = new URL(w.chrome.windowsCreated[0]!.url).searchParams.get('requestId')!;

    expectOk(await w.send({ type: 'zt:resolveAllow', requestId, decision: 'allow' }, ALLOW_SENDER));
    const result = await pending;
    if (!('batch' in result)) {
      throw new Error(`expected a batch, got ${JSON.stringify(result)}`);
    }
    const batch: SendBatch = result.batch;
    expect(Object.keys(batch).sort()).toEqual(['ciphertext', 'iv', 'wrappedKey']);
    expect(JSON.stringify(batch)).not.toMatch(/Jane|Example|Bob|Stone|07700/);
    expect(w.chrome.windowsRemoved).toContain(windowId);

    const plaintext = await decryptBatch(batch);
    expect(plaintext.rows.sort((a, b) => a.code.localeCompare(b.code))).toEqual(
      [
        { code: macc1!, phone: '+447700900123', firstName: 'Jane' },
        { code: macc2!, phone: '+447700900456', firstName: 'Bob' },
      ].sort((a, b) => a.code.localeCompare(b.code)),
    );
    expect(plaintext.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('closing the window with no decision refuses the same as Deny', async () => {
    const [macc1] = await codesFor(['Macc1']);
    const pending = w.send<EncryptForSendResult>({
      type: 'zt:encryptForSend',
      operation: 'Send SMS messages',
      codes: [macc1!],
      peopleCount: 1,
      origin: PAGE_ORIGIN,
    });
    await vi.waitFor(() => expect(w.chrome.windowsCreated).toHaveLength(1));
    // `windows.create`'s `.then` (which records the window id against the
    // pending request) runs a tick after `windowsCreated` is pushed to, so
    // a macrotask flush is needed before the id is there to match on.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // `createBackground` alone wires no `chrome.windows.onRemoved` listener
    // (only `installBackground` does, for the real worker); call the
    // background's own handler directly, as `background.test.ts` does for
    // `onIdleState`/`onCeremonyPort`.
    w.bg.onWindowRemoved(1);
    expect(await pending).toEqual({ refused: 'denied' });
  });

  it('refuses `zt:getAllowRequest` and `zt:resolveAllow` from outside the extension', async () => {
    await expect(w.send({ type: 'zt:getAllowRequest', requestId: 'x' }, CONTENT_SENDER)).resolves.toMatchObject({ ok: false, error: 'forbidden' });
    await expect(w.send({ type: 'zt:resolveAllow', requestId: 'x', decision: 'allow' }, CONTENT_SENDER)).resolves.toMatchObject({
      ok: false,
      error: 'forbidden',
    });
  });
});

describe('codes follow the agreed rules', () => {
  let w: World;

  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  async function listed(): Promise<CodeView[]> {
    return codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
  }

  it('uses a `ref-` username as the code, and lists that person with an empty username', async () => {
    expectOk(await w.send({ type: 'applyImport', text: 'reference,name,phone\nref-k3m9q2xa,Pat Reed,07700 900789', fields: [] }));
    const codes = await listed();
    expect(codes).toContainEqual({ code: 'ref-k3m9q2xa', username: '', hasValidMobile: true });
    expect(codes.filter((c) => c.code === 'ref-k3m9q2xa')).toHaveLength(1);
  });

  it('gives a deleted person who is added again with the same email the same code', async () => {
    const before = byUsername(await listed(), 'Macc3').code;
    expectOk(await w.send({ type: 'deletePerson', username: 'Macc3' }));
    expectOk(await w.send({ type: 'addPerson', username: 'Macc3-again', email: 'SAM@example.org' }));
    expect(byUsername(await listed(), 'Macc3-again').code).toBe(before);
  });

  it('keeps the history after Chrome restarts', async () => {
    const before = byUsername(await listed(), 'Macc3').code;
    expectOk(await w.send({ type: 'deletePerson', username: 'Macc3' }));
    const restarted = createBackground(FakeChrome.from(w.chrome.snapshot()).api, () => w.clock.t);
    expectOk(await restarted.handle({ type: 'unlock', secret: { type: 'password', password: 'violet harbour lantern 47' } } as Request, PAGE_SENDER));
    expectOk(await restarted.handle({ type: 'addPerson', username: 'Macc3-again', email: 'sam@example.org' } as Request, PAGE_SENDER));
    const after = codesOf((await restarted.handle({ type: 'zt:listCodes' }, PAGE_SENDER)) as ListCodesResult);
    expect(byUsername(after, 'Macc3-again').code).toBe(before);
  });

  it('cleans up two people with the same code on the next SMS operation: the first keeps it, the second gets a new one', async () => {
    const jane = byUsername(await listed(), 'Macc1').code;
    // Same email as Macc1, so the history gives the new person Macc1's code.
    expectOk(await w.send({ type: 'addPerson', username: 'Macc9', email: 'jane@example.org' }));
    const codes = await listed();
    expect(byUsername(codes, 'Macc1').code).toBe(jane);
    expect(byUsername(codes, 'Macc9').code).toMatch(/^ref-[a-z0-9]{8}$/);
    expect(byUsername(codes, 'Macc9').code).not.toBe(jane);
    expect(new Set(codes.map((c) => c.code)).size).toBe(codes.length);
    // The clean-up is stored: the next call gives the same codes.
    expect((await listed()).map((c) => c.code).sort()).toEqual(codes.map((c) => c.code).sort());
  });

  it('shows the name over a page marker that holds the code', async () => {
    const jane = byUsername(await listed(), 'Macc1').code;
    const response = await w.send<{ ok: true; names: Record<string, string> }>({ type: 'lookupNames', ids: [jane.toUpperCase(), 'macc2'] }, CONTENT_SENDER);
    expect(response.names).toEqual({ [jane]: 'Jane Example', macc2: 'Bob Stone' });
  });
});

describe('zt:encryptForSend follows the agreed rules', () => {
  let w: World;

  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  function sendFor(codes: string[]): Promise<EncryptForSendResult> {
    return w.send<EncryptForSendResult>({ type: 'zt:encryptForSend', operation: 'Send SMS messages', codes, peopleCount: codes.length, origin: PAGE_ORIGIN });
  }

  async function requestIdOf(index: number): Promise<string> {
    await vi.waitFor(() => expect(w.chrome.windowsCreated.length).toBeGreaterThan(index));
    return new URL(w.chrome.windowsCreated[index]!.url).searchParams.get('requestId')!;
  }

  it('leaves a code with no valid UK mobile out of the count, the same as out of the batch', async () => {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const pending = sendFor([byUsername(codes, 'Macc1').code, byUsername(codes, 'Macc3').code]);
    const requestId = await requestIdOf(0);
    const { request } = expectOk(await w.send({ type: 'zt:getAllowRequest', requestId }, ALLOW_SENDER)) as { request: AllowRequestView };
    expect(request.peopleCount).toBe(1);
    expectOk(await w.send({ type: 'zt:resolveAllow', requestId, decision: 'allow' }, ALLOW_SENDER));
    const result = await pending;
    if (!('batch' in result)) {
      throw new Error(`expected a batch, got ${JSON.stringify(result)}`);
    }
    expect((await decryptBatch(result.batch)).rows.map((r) => r.firstName)).toEqual(['Jane']);
  });

  it('sends the first name of a person saved before the name split, and saves the split', async () => {
    // A list sealed before codes existed: no `firstName`, no `lastName`, no `code`.
    const local = w.chrome.local.data as Record<string, any>;
    const rawDataKey = fromBase64((w.chrome.session.data as Record<string, any>)[UNLOCKED_KEY].dataKey);
    const saved = await openList(rawDataKey, local[VAULT_KEY].data);
    const old = saved.map(({ firstName, lastName, code, ...rest }) => (void firstName, void lastName, void code, rest)) as PersonRecord[];
    local[VAULT_KEY] = { ...local[VAULT_KEY], data: await sealList(rawDataKey, old) };

    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const pending = sendFor([byUsername(codes, 'Macc1').code, byUsername(codes, 'Macc2').code]);
    const requestId = await requestIdOf(0);
    expectOk(await w.send({ type: 'zt:resolveAllow', requestId, decision: 'allow' }, ALLOW_SENDER));
    const result = await pending;
    if (!('batch' in result)) {
      throw new Error(`expected a batch, got ${JSON.stringify(result)}`);
    }
    expect((await decryptBatch(result.batch)).rows.map((r) => r.firstName).sort()).toEqual(['Bob', 'Jane']);
    const after = await openList(rawDataKey, (w.chrome.local.data as Record<string, any>)[VAULT_KEY].data);
    expect(after.find((p) => p.username === 'Macc1')).toMatchObject({ firstName: 'Jane', lastName: 'Example' });
  });

  it('a second request while an Allow window is open replaces it: the first send is denied, and only the second can be allowed', async () => {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const first = sendFor([byUsername(codes, 'Macc1').code]);
    const firstId = await requestIdOf(0);
    // The worker records the window id one step after `windows.create` answers.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = sendFor([byUsername(codes, 'Macc2').code]);
    expect(await first).toEqual({ refused: 'denied' });
    const secondId = await requestIdOf(1);
    expect(w.chrome.windowsRemoved).toEqual([1]);
    expect(await w.send({ type: 'zt:getAllowRequest', requestId: firstId }, ALLOW_SENDER)).toMatchObject({ ok: false, error: 'not-found' });
    expect(await w.send({ type: 'zt:resolveAllow', requestId: firstId, decision: 'allow' }, ALLOW_SENDER)).toMatchObject({ ok: false, error: 'not-found' });

    expectOk(await w.send({ type: 'zt:resolveAllow', requestId: secondId, decision: 'allow' }, ALLOW_SENDER));
    const result = await second;
    if (!('batch' in result)) {
      throw new Error(`expected a batch, got ${JSON.stringify(result)}`);
    }
    expect((await decryptBatch(result.batch)).rows.map((r) => r.firstName)).toEqual(['Bob']);
  });

  it('a request refused as locked leaves the open Allow window as it is', async () => {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const first = sendFor([byUsername(codes, 'Macc1').code]);
    await requestIdOf(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expectOk(await w.send({ type: 'lock' }));
    expect(await sendFor([byUsername(codes, 'Macc2').code])).toEqual({ refused: 'locked' });
    expect(w.chrome.windowsRemoved).toEqual([]);
    expect(w.chrome.windowsCreated).toHaveLength(1);
    w.bg.onWindowRemoved(1);
    expect(await first).toEqual({ refused: 'denied' });
  });

  it('a person deleted while the Allow window is open is refused as `changed`, not sent short of the shown count', async () => {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const pending = sendFor([byUsername(codes, 'Macc1').code, byUsername(codes, 'Macc2').code]);
    const requestId = await requestIdOf(0);
    const { request } = expectOk(await w.send({ type: 'zt:getAllowRequest', requestId }, ALLOW_SENDER)) as { request: AllowRequestView };
    expect(request.peopleCount).toBe(2);

    // The admin, in the main popup, deletes one of the two people the open
    // Allow window already shows a count for.
    expectOk(await w.send({ type: 'deletePerson', username: 'Macc2' }));

    expectOk(await w.send({ type: 'zt:resolveAllow', requestId, decision: 'allow' }, ALLOW_SENDER));
    expect(await pending).toEqual({ refused: 'changed' });
  });
});

describe('zt:encryptForSend keeps one Allow window', () => {
  let w: World;

  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  function sendFor(codes: string[], origin = PAGE_ORIGIN, operation: unknown = 'Send SMS messages'): Promise<EncryptForSendResult> {
    return w.send<EncryptForSendResult>({ type: 'zt:encryptForSend', operation, codes, peopleCount: codes.length, origin });
  }

  async function denyWindow(index: number): Promise<void> {
    await vi.waitFor(() => expect(w.chrome.windowsCreated.length).toBeGreaterThan(index));
    const requestId = new URL(w.chrome.windowsCreated[index]!.url).searchParams.get('requestId')!;
    expectOk(await w.send({ type: 'zt:resolveAllow', requestId, decision: 'deny' }, ALLOW_SENDER));
  }

  it('two requests sent together leave one window: the first send is denied, and the second owns the window that stays', async () => {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const jane = byUsername(codes, 'Macc1').code;
    const first = sendFor([jane]);
    const second = sendFor([jane]);
    expect(await first).toEqual({ refused: 'denied' });
    await vi.waitFor(() => expect(w.chrome.windowsRemoved).toEqual([1]));
    await denyWindow(1);
    expect(await second).toEqual({ refused: 'denied' });
    expect(w.chrome.windowsCreated).toHaveLength(2);
  });

  it('a window replaced before its id arrives closes as soon as the id arrives', async () => {
    const jane = byUsername(codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' })), 'Macc1').code;
    w.chrome.holdCreate = true;
    const first = sendFor([jane]);
    await vi.waitFor(() => expect(w.chrome.heldCreates).toHaveLength(1));
    const second = sendFor([jane]);
    expect(await first).toEqual({ refused: 'denied' });
    await vi.waitFor(() => expect(w.chrome.heldCreates).toHaveLength(2));
    expect(w.chrome.windowsRemoved).toEqual([]);
    w.chrome.heldCreates[0]!();
    await vi.waitFor(() => expect(w.chrome.windowsRemoved).toEqual([1]));
    w.chrome.heldCreates[1]!();
    await denyWindow(1);
    expect(await second).toEqual({ refused: 'denied' });
    expect(w.chrome.windowsRemoved).toEqual([1, 2]);
  });

  it('gives the slot back after an origin with no pinned key, and after a refused request', async () => {
    const jane = byUsername(codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' })), 'Macc1').code;
    expect(await sendFor([jane], 'https://unknown.example.org')).toEqual({ refused: 'unknown-origin' });
    for (const operation of ['', '   ', 42, 'x'.repeat(81)]) {
      expect(await sendFor([jane], PAGE_ORIGIN, operation)).toMatchObject({ ok: false, error: 'invalid' });
    }
    // The longest wording a page may give is still a valid request.
    const next = sendFor([jane], PAGE_ORIGIN, 'x'.repeat(80));
    await denyWindow(0);
    expect(await next).toEqual({ refused: 'denied' });
  });

  it('gives the slot back when the window closes with no decision', async () => {
    const jane = byUsername(codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' })), 'Macc1').code;
    const first = sendFor([jane]);
    await vi.waitFor(() => expect(w.chrome.windowsCreated).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    w.bg.onWindowRemoved(1);
    expect(await first).toEqual({ refused: 'denied' });
    const next = sendFor([jane]);
    await denyWindow(1);
    expect(await next).toEqual({ refused: 'denied' });
  });
});

describe('NationBuilder consent bars texts (src/consent.ts)', () => {
  let w: World;

  // Bob (Macc2) has "Receive text messages" off in NationBuilder; Jane (Macc1) has it on.
  const NB_CONSENT_CSV = [
    'name,address,postcode,area,email,phone,joinDate,nationbuilderId,emailOptIn,smsOptIn,doNotContact,doNotCall,emailBad,mobileBad',
    'Jane Example,1 High Street,AB1 2CD,North,jane@example.org,07700 900123,2026-01-01,,true,true,false,false,false,false',
    'Bob Stone,2 Low Road,ZZ1 1ZZ,North,bob@example.org,07700 900456,2026-01-01,,true,false,false,false,false,false',
  ].join('\n');

  beforeEach(async () => {
    w = world();
    await setUp(w);
    expectOk(await w.send({ type: 'applyImport', text: NB_CONSENT_CSV, fields: [] }));
  }, SLOW);

  it('lists a person NationBuilder consent bars from texts with hasValidMobile false', async () => {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    expect(byUsername(codes, 'Macc1')).toMatchObject({ hasValidMobile: true });
    expect(byUsername(codes, 'Macc2')).toMatchObject({ hasValidMobile: false });
  });

  it('leaves that person out of the Allow count and out of the batch', async () => {
    const codes = codesOf(await w.send<ListCodesResult>({ type: 'zt:listCodes' }));
    const pending = w.send<EncryptForSendResult>({
      type: 'zt:encryptForSend', operation: 'Send SMS messages',
      codes: [byUsername(codes, 'Macc1').code, byUsername(codes, 'Macc2').code], peopleCount: 2, origin: PAGE_ORIGIN,
    });
    await vi.waitFor(() => expect(w.chrome.windowsCreated.length).toBeGreaterThan(0));
    const requestId = new URL(w.chrome.windowsCreated[0]!.url).searchParams.get('requestId')!;
    const { request } = expectOk(await w.send({ type: 'zt:getAllowRequest', requestId }, ALLOW_SENDER)) as { request: AllowRequestView };
    expect(request.peopleCount).toBe(1);
    expectOk(await w.send({ type: 'zt:resolveAllow', requestId, decision: 'allow' }, ALLOW_SENDER));
    const result = await pending;
    if (!('batch' in result)) {
      throw new Error(`expected a batch, got ${JSON.stringify(result)}`);
    }
    expect((await decryptBatch(result.batch)).rows.map((r) => r.firstName)).toEqual(['Jane']);
  });
});
