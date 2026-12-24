/**
 * The branch finance requests of the service worker (`src/background-finance.ts`,
 * RestoreMemberEngagement #4407): the donor window, the encrypt window, open
 * and save, the folder export, the key file and the backup. The windows
 * themselves run in `tests/e2e/translator.spec.ts`; here a fake
 * `chrome.windows` stands in for them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackground, type Background, type MessageSender } from '../../src/background';
import { EXPORT_PORT_PREFIX, type ExportPortMessage, type FinanceRequestView, type Request } from '../../src/messages';
import { fromBase64, toBase64 } from '../../src/vault';
import { CONTENT_SENDER, EXTENSION_ID, EXTENSION_ORIGIN, FakeChrome, PAGE_SENDER } from './fake-chrome';

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);
const SLOW = 30_000;
const ORIGIN = 'https://app.example.org';
const WINDOW_SENDER: MessageSender = { id: EXTENSION_ID, url: `${EXTENSION_ORIGIN}encrypt.html?requestId=x` };
const PASSWORD = 'violet harbour lantern 47';

interface World {
  chrome: FakeChrome;
  bg: Background;
  clock: { t: number };
  /** As the page sends it, through the content script. */
  page<T = any>(request: object): Promise<T>;
  /** As a finance window or the popup sends it. */
  ext<T = any>(request: object): Promise<T>;
}

function world(chrome = new FakeChrome()): World {
  const clock = { t: T0 };
  const bg = createBackground(chrome.api, () => clock.t);
  return {
    chrome,
    bg,
    clock,
    page: (request) => bg.handle({ origin: ORIGIN, ...request } as Request, CONTENT_SENDER) as Promise<any>,
    ext: (request) => bg.handle(request as Request, WINDOW_SENDER) as Promise<any>,
  };
}

function ok(response: any): any {
  expect(response).toMatchObject({ ok: true });
  return response;
}

async function setUp(w: World): Promise<void> {
  ok(await w.bg.handle({ type: 'setupAddPassword', password: PASSWORD } as Request, PAGE_SENDER));
  ok(await w.bg.handle({ type: 'setupMakeRecovery' } as Request, PAGE_SENDER));
  ok(await w.bg.handle({ type: 'setupFinish', saved: true } as Request, PAGE_SENDER));
}

/** The request id of the newest window the worker opened, and its page. */
async function openedWindow(w: World, count: number): Promise<{ requestId: string; page: string; windowId: number }> {
  await vi.waitFor(() => expect(w.chrome.windowsCreated).toHaveLength(count));
  // The worker records the window id one step after `windows.create` answers.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const url = new URL(w.chrome.windowsCreated[count - 1]!.url);
  // The fake gives window ids 1, 2, 3 in order.
  return { requestId: url.searchParams.get('requestId')!, page: url.pathname.slice(1), windowId: count };
}

async function view(w: World, requestId: string): Promise<FinanceRequestView> {
  return ok(await w.ext({ type: 'zt:getFinanceRequest', requestId })).request;
}

function file(name: string, text: string, type = 'text/plain') {
  return { name, type, data: toBase64(new TextEncoder().encode(text)) };
}

/** Encrypts `files` through the encrypt window, for a branch whose key the page gives as `branchKey`. */
async function encrypt(w: World, files: ReturnType<typeof file>[], branchKey: unknown = null): Promise<any> {
  const count = w.chrome.windowsCreated.length + 1;
  const pending = w.page({ type: 'zt:encryptFinanceFiles', operation: 'Attach receipts to claim', branchKey, branchName: 'Canterbury', maxBytes: 1000 });
  const { requestId } = await openedWindow(w, count);
  ok(await w.ext({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'encrypt', files }));
  return pending;
}

interface TestPort {
  name: string;
  onMessage: { addListener(fn: (message: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
  postMessage(message: unknown): void;
  received: ExportPortMessage[];
  /** Answers each message the worker sends, as the export window does after it writes the file. */
  autoAck: boolean;
  reply(message: unknown): void;
  disconnect(): void;
}

function exportPort(requestId: string): TestPort {
  const onMessage: ((message: unknown) => void)[] = [];
  const onDisconnect: (() => void)[] = [];
  const port: TestPort = {
    name: `${EXPORT_PORT_PREFIX}${requestId}`,
    onMessage: { addListener: (fn) => void onMessage.push(fn) },
    onDisconnect: { addListener: (fn) => void onDisconnect.push(fn) },
    received: [],
    autoAck: true,
    postMessage(message) {
      const value = message as ExportPortMessage;
      port.received.push(value);
      if (port.autoAck) queueMicrotask(() => port.reply({ id: value.id, ok: true }));
    },
    reply: (message) => onMessage.forEach((fn) => fn(message)),
    disconnect: () => onDisconnect.forEach((fn) => fn()),
  };
  return port;
}

describe('the donor window (board Z4)', () => {
  let w: World;
  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  it('Save adds the donor to the list and gives the page the code only; the codes table leaves the donor out', async () => {
    const pending = w.page({ type: 'zt:enterDonor' });
    const { requestId, page, windowId } = await openedWindow(w, 1);
    expect(page).toBe('donor.html');
    expect(await view(w, requestId)).toEqual({ kind: 'donor', origin: ORIGIN, operation: 'Record donation' });
    ok(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'save', name: '  Jane Example ', address: '1 High Street', electoralNumber: 'PD1-123' }));
    const result = await pending;
    expect(result).toEqual({ code: expect.stringMatching(/^D-[0-9A-Z]{5}$/) });
    expect(w.chrome.windowsRemoved).toContain(windowId);
    const { people } = ok(await w.ext({ type: 'getPeople' }));
    expect(people).toEqual([expect.objectContaining({ username: result.code, code: result.code, name: 'Jane Example', kind: 'donor', address: '1 High Street', electoralNumber: 'PD1-123', firstName: 'Jane', lastName: 'Example' })]);
    expect(await w.page({ type: 'zt:listCodes' })).toEqual({ codes: [] });
    // A marker with the donor code shows the name.
    const names = await w.bg.handle({ type: 'lookupNames', ids: [result.code.toLowerCase()] } as Request, CONTENT_SENDER);
    expect(names).toMatchObject({ ok: true, names: { [result.code.toLowerCase()]: 'Jane Example' } });
  });

  it('a donor with no name is refused and the window stays open', async () => {
    void w.page({ type: 'zt:enterDonor' });
    const { requestId } = await openedWindow(w, 1);
    expect(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'save', name: '  ' })).toMatchObject({ ok: false, error: 'invalid' });
    expect(w.chrome.windowsRemoved).toEqual([]);
  });

  it('Cancel, or closing the window, gives the page denied', async () => {
    const first = w.page({ type: 'zt:enterDonor' });
    const { requestId } = await openedWindow(w, 1);
    ok(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'cancel' }));
    expect(await first).toEqual({ refused: 'denied' });
    const second = w.page({ type: 'zt:enterDonor' });
    const opened = await openedWindow(w, 2);
    w.bg.onWindowRemoved(opened.windowId);
    expect(await second).toEqual({ refused: 'denied' });
  });

  it('a locked list refuses and opens no window', async () => {
    ok(await w.ext({ type: 'lock' }));
    expect(await w.page({ type: 'zt:enterDonor' })).toEqual({ refused: 'locked' });
    expect(w.chrome.windowsCreated).toEqual([]);
  });

  it('a content script cannot answer a finance window', async () => {
    void w.page({ type: 'zt:enterDonor' });
    const { requestId } = await openedWindow(w, 1);
    expect(await w.bg.handle({ type: 'zt:resolveDonor', requestId, decision: 'save', name: 'X' } as Request, CONTENT_SENDER)).toMatchObject({ ok: false, error: 'forbidden' });
    expect(await w.bg.handle({ type: 'zt:getFinanceRequest', requestId } as Request, CONTENT_SENDER)).toMatchObject({ ok: false, error: 'forbidden' });
  });
});

describe('the donor window subtitle', () => {
  it('shows the action the page names, and a page action that is too long is refused', async () => {
    const w = world();
    await setUp(w);
    void w.page({ type: 'zt:enterDonor', operation: '  Record a gift ' });
    const { requestId } = await openedWindow(w, 1);
    expect(await view(w, requestId)).toEqual({ kind: 'donor', origin: ORIGIN, operation: 'Record a gift' });
    expect(await w.page({ type: 'zt:pickDonor', operation: 'x'.repeat(81) })).toMatchObject({ ok: false, error: 'invalid' });
  }, SLOW);
});

describe('the Select donor window (zt:pickDonor)', () => {
  let w: World;
  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  /** Adds a donor through the "Enter the donor" window and answers its code. */
  async function addDonor(name: string): Promise<string> {
    const count = w.chrome.windowsCreated.length + 1;
    const pending = w.page({ type: 'zt:enterDonor' });
    const { requestId } = await openedWindow(w, count);
    ok(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'save', name }));
    return (await pending).code;
  }

  it('lists only the donors, by name, and Pick gives the page the existing code only', async () => {
    const zoe = await addDonor('Zoe Example');
    const ada = await addDonor('Ada Example');
    ok(await w.ext({ type: 'addPerson', username: 'Macc1', email: 'jane@example.org' }));
    const pending = w.page({ type: 'zt:pickDonor' });
    const { requestId, page, windowId } = await openedWindow(w, 3);
    expect(page).toBe('donor.html');
    expect(await view(w, requestId)).toEqual({
      kind: 'pickDonor',
      origin: ORIGIN,
      operation: 'Record donation',
      donors: [
        { code: ada, name: 'Ada Example' },
        { code: zoe, name: 'Zoe Example' },
      ],
    });
    ok(await w.ext({ type: 'zt:resolvePickDonor', requestId, decision: 'pick', code: zoe.toLowerCase() }));
    expect(await pending).toEqual({ code: zoe });
    expect(w.chrome.windowsRemoved).toContain(windowId);
    // No new person: the list still has the two donors and the volunteer.
    expect(ok(await w.ext({ type: 'getPeople' })).people).toHaveLength(3);
  }, SLOW);

  it('a code that is not a donor in the list is refused and the window stays open', async () => {
    await addDonor('Ada Example');
    ok(await w.ext({ type: 'addPerson', username: 'Macc1', email: 'jane@example.org' }));
    void w.page({ type: 'zt:pickDonor' });
    const { requestId, windowId } = await openedWindow(w, 2);
    expect(await w.ext({ type: 'zt:resolvePickDonor', requestId, decision: 'pick', code: 'Macc1' })).toMatchObject({ ok: false, error: 'invalid' });
    expect(await w.ext({ type: 'zt:resolvePickDonor', requestId, decision: 'pick', code: 'D-NOPE1' })).toMatchObject({ ok: false, error: 'invalid' });
    expect(await w.ext({ type: 'zt:resolvePickDonor', requestId, decision: 'pick' })).toMatchObject({ ok: false, error: 'invalid' });
    // Window 1 is the Enter donor window of addDonor, which closes after Save.
    // Only the pick window must stay open.
    expect(w.chrome.windowsRemoved).not.toContain(windowId);
  }, SLOW);

  it('Cancel, or closing the window, gives the page denied', async () => {
    const first = w.page({ type: 'zt:pickDonor' });
    const { requestId } = await openedWindow(w, 1);
    ok(await w.ext({ type: 'zt:resolvePickDonor', requestId, decision: 'cancel' }));
    expect(await first).toEqual({ refused: 'denied' });
    const second = w.page({ type: 'zt:pickDonor' });
    const opened = await openedWindow(w, 2);
    w.bg.onWindowRemoved(opened.windowId);
    expect(await second).toEqual({ refused: 'denied' });
  }, SLOW);

  it('a locked list refuses and opens no window', async () => {
    ok(await w.ext({ type: 'lock' }));
    expect(await w.page({ type: 'zt:pickDonor' })).toEqual({ refused: 'locked' });
    expect(w.chrome.windowsCreated).toEqual([]);
  }, SLOW);

  it('a content script cannot answer the pick window, and the enter window cannot be answered as a pick', async () => {
    void w.page({ type: 'zt:pickDonor' });
    const { requestId } = await openedWindow(w, 1);
    expect(await w.bg.handle({ type: 'zt:resolvePickDonor', requestId, decision: 'cancel' } as Request, CONTENT_SENDER)).toMatchObject({ ok: false, error: 'forbidden' });
    expect(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'cancel' })).toMatchObject({ ok: false, error: 'not-found' });
    expect(await w.ext({ type: 'zt:resolvePickDonor', requestId: 'nope', decision: 'cancel' })).toMatchObject({ ok: false, error: 'not-found' });
  }, SLOW);
});

describe('one donor or encrypt window at a time (#4464)', () => {
  let w: World;
  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  const RECEIPTS = { type: 'zt:encryptFinanceFiles', operation: 'Attach receipts to claim', branchKey: null, branchName: 'Canterbury', maxBytes: 1000 };
  const FRONT = { focused: true, state: 'normal' };

  it('the same step brings the open window to the front, and the window answers the newer request', async () => {
    const first = w.page({ type: 'zt:enterDonor' });
    const { requestId, windowId } = await openedWindow(w, 1);
    const second = w.page({ type: 'zt:enterDonor' });
    expect(await first).toEqual({ refused: 'denied' });
    expect(w.chrome.windowsUpdated).toEqual([{ windowId, updateInfo: FRONT }]);
    expect(w.chrome.windowsCreated).toHaveLength(1);
    ok(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'save', name: 'Jane Example' }));
    expect(await second).toEqual({ code: expect.stringMatching(/^D-[0-9A-Z]{5}$/) });
    expect(w.chrome.windowsRemoved).toEqual([windowId]);
  });

  it('the same encrypt step keeps the open window, so the files the admin chose stay', async () => {
    const first = w.page(RECEIPTS);
    const { requestId, windowId } = await openedWindow(w, 1);
    const second = w.page(RECEIPTS);
    expect(await first).toEqual({ refused: 'denied' });
    expect(w.chrome.windowsUpdated).toEqual([{ windowId, updateInfo: FRONT }]);
    ok(await w.ext({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'encrypt', files: [file('receipt.pdf', 'r')] }));
    expect(await second).toMatchObject({ files: [expect.objectContaining({ fileName: expect.stringMatching(/^F-/i) })] });
  });

  it.each([
    ['another request type', { type: 'zt:pickDonor' }, { type: 'zt:enterDonor' }],
    ['another action line', { type: 'zt:enterDonor' }, { type: 'zt:enterDonor', operation: 'Record a gift' }],
    ['another page origin', { type: 'zt:enterDonor' }, { type: 'zt:enterDonor', origin: 'https://other.example.org' }],
    ['another branch name', RECEIPTS, { ...RECEIPTS, branchName: 'Dover' }],
    ['another size limit', RECEIPTS, { ...RECEIPTS, maxBytes: 2000 }],
    ['another encrypt action', RECEIPTS, { ...RECEIPTS, operation: 'Attach receipt to donation' }],
    ['a branch key where there was none', RECEIPTS, { ...RECEIPTS, branchKey: { keyId: 'k1', fingerprint: 'aa' } }],
  ])('%s closes the open window, denies the older request and opens a new window', async (_name, older, newer) => {
    const first = w.page(older);
    const opened = await openedWindow(w, 1);
    const second = w.page(newer);
    expect(await first).toEqual({ refused: 'denied' });
    const next = await openedWindow(w, 2);
    expect(w.chrome.windowsRemoved).toEqual([opened.windowId]);
    expect(w.chrome.windowsUpdated).toEqual([]);
    expect(await w.ext({ type: 'zt:getFinanceRequest', requestId: opened.requestId })).toMatchObject({ ok: false, error: 'not-found' });
    w.bg.onWindowRemoved(next.windowId);
    expect(await second).toEqual({ refused: 'denied' });
  });

  it('a branch key with another fingerprint is another step', async () => {
    const { files, newKey } = await encrypt(w, [file('a.txt', 'a')]);
    expect(files).toHaveLength(1);
    void w.page({ ...RECEIPTS, branchKey: newKey });
    const opened = await openedWindow(w, 2);
    void w.page({ ...RECEIPTS, branchKey: { ...newKey, fingerprint: 'other' } });
    await openedWindow(w, 3);
    expect(w.chrome.windowsRemoved).toContain(opened.windowId);
  });

  it('a locked list refuses the newer request and leaves the open window as it is', async () => {
    const first = w.page({ type: 'zt:enterDonor' });
    const opened = await openedWindow(w, 1);
    ok(await w.ext({ type: 'lock' }));
    expect(await w.page({ type: 'zt:pickDonor' })).toEqual({ refused: 'locked' });
    expect(w.chrome.windowsRemoved).toEqual([]);
    expect(w.chrome.windowsCreated).toHaveLength(1);
    w.bg.onWindowRemoved(opened.windowId);
    expect(await first).toEqual({ refused: 'denied' });
  });

  it('two requests that arrive together leave one window, which answers the second', async () => {
    const first = w.page({ type: 'zt:enterDonor' });
    const second = w.page({ type: 'zt:enterDonor' });
    expect(await first).toEqual({ refused: 'denied' });
    const { requestId } = await openedWindow(w, 1);
    // The window id was not known yet, so there was no window to bring to the front.
    expect(w.chrome.windowsUpdated).toEqual([]);
    ok(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'cancel' }));
    expect(await second).toEqual({ refused: 'denied' });
    expect(w.chrome.windowsCreated).toHaveLength(1);
  });

  it('a window replaced before its id arrives closes as soon as the id arrives', async () => {
    w.chrome.holdCreate = true;
    const first = w.page({ type: 'zt:enterDonor' });
    await vi.waitFor(() => expect(w.chrome.heldCreates).toHaveLength(1));
    void w.page({ type: 'zt:pickDonor' });
    expect(await first).toEqual({ refused: 'denied' });
    await vi.waitFor(() => expect(w.chrome.heldCreates).toHaveLength(2));
    expect(w.chrome.windowsRemoved).toEqual([]);
    w.chrome.heldCreates[0]!();
    await vi.waitFor(() => expect(w.chrome.windowsRemoved).toEqual([1]));
    w.chrome.heldCreates[1]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(w.chrome.windowsRemoved).toEqual([1]);
  });

  it('a saved-file window does not take the slot, and a donor window does not close it', async () => {
    const { files } = await encrypt(w, [file('a.txt', 'a')]);
    void w.page({ type: 'zt:openFinanceFile', ...files[0] });
    const saved = await openedWindow(w, 2);
    expect(saved.page).toBe('saved.html');
    void w.page({ type: 'zt:enterDonor' });
    await openedWindow(w, 3);
    expect(w.chrome.windowsRemoved).not.toContain(saved.windowId);
  });
});

describe('the encrypt window (boards F2, F6) and open and save (board F4)', () => {
  let w: World;
  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  it('the first file of a branch makes the key; the page gets ciphertext, a file code and the new key id only', async () => {
    const pending = w.page({ type: 'zt:encryptFinanceFiles', operation: 'Attach receipts to claim', branchKey: null, branchName: 'Canterbury', maxBytes: 1000 });
    const { requestId, page } = await openedWindow(w, 1);
    expect(page).toBe('encrypt.html');
    expect(await view(w, requestId)).toMatchObject({ kind: 'encrypt', operation: 'Attach receipts to claim', branchName: 'Canterbury', branchKey: null, heldKey: null, maxBytes: 1000, lastBackupAt: null });
    ok(await w.ext({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'encrypt', files: [file('receipt-tesco.pdf', 'tesco receipt')] }));
    const result = await pending;
    expect(result.newKey).toEqual({ keyId: expect.stringMatching(/^K-/), fingerprint: expect.stringMatching(/^[0-9A-F]{4}-[0-9A-F]{4}$/) });
    expect(result.files).toEqual([{ fileName: expect.stringMatching(/^F-[0-9A-Z]{8}$/), keyId: result.newKey.keyId, iv: expect.any(String), ciphertext: expect.any(String), size: expect.any(Number) }]);
    expect(JSON.stringify(result)).not.toContain('tesco');
    // The marker for the file code shows the real name.
    const code = result.files[0].fileName.toLowerCase();
    expect(await w.bg.handle({ type: 'lookupNames', ids: [code] } as Request, CONTENT_SENDER)).toMatchObject({ names: { [code]: 'receipt-tesco.pdf' } });
    // A second request with the branch key reuses it, and makes no new key.
    const again = await encrypt(w, [file('b.txt', 'b')], result.newKey);
    expect(again.newKey).toBeUndefined();
    expect(again.files[0].keyId).toBe(result.newKey.keyId);
  });

  it('openFinanceFile decrypts the file and the saved window takes it once', async () => {
    const { files } = await encrypt(w, [file('receipt-tesco.pdf', 'tesco receipt', 'application/pdf')]);
    const pending = w.page({ type: 'zt:openFinanceFile', ...files[0] });
    const { requestId, page } = await openedWindow(w, 2);
    expect(page).toBe('saved.html');
    const taken = ok(await w.ext({ type: 'zt:takeSavedFile', requestId }));
    expect(taken.file.name).toBe('receipt-tesco.pdf');
    expect(taken.file.type).toBe('application/pdf');
    expect(new TextDecoder().decode(fromBase64(taken.file.data))).toBe('tesco receipt');
    expect(await pending).toEqual({ saved: true });
    expect(await w.ext({ type: 'zt:takeSavedFile', requestId })).toMatchObject({ ok: false, error: 'not-found' });
  });

  it('a key this computer does not hold: the window shows board F6, and an open is refused no-key', async () => {
    const branchKey = { keyId: 'K-ABCDEF', fingerprint: '1234-5678' };
    void w.page({ type: 'zt:encryptFinanceFiles', operation: 'Attach', branchKey, branchName: '', maxBytes: 1000 });
    const { requestId } = await openedWindow(w, 1);
    expect(await view(w, requestId)).toMatchObject({ branchKey, heldKey: null });
    expect(await w.ext({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'encrypt', files: [file('a.txt', 'a')] })).toMatchObject({ ok: false, error: 'no-key' });
    expect(await w.page({ type: 'zt:openFinanceFile', fileName: 'F-AAAAAAAA', keyId: 'K-ABCDEF', iv: 'AAAA', ciphertext: 'AAAA' })).toEqual({ refused: 'no-key' });
  });

  it('a file over the limit is refused and the window stays open', async () => {
    void w.page({ type: 'zt:encryptFinanceFiles', operation: 'Attach', branchKey: null, branchName: '', maxBytes: 4 });
    const { requestId } = await openedWindow(w, 1);
    const response = await w.ext({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'encrypt', files: [file('big.txt', 'too big')] });
    expect(response).toMatchObject({ ok: false, error: 'invalid', message: expect.stringContaining('big.txt') });
    expect(await w.ext({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'encrypt', files: [] })).toMatchObject({ ok: false, error: 'invalid' });
  });

  it.each([
    [{ operation: '' }],
    [{ operation: 'x'.repeat(81) }],
    [{ branchKey: { keyId: '', fingerprint: 'F' } }],
  ])('a request with %j is refused as invalid', async (change) => {
    const response = await w.page({ type: 'zt:encryptFinanceFiles', operation: 'Attach', branchKey: null, branchName: '', maxBytes: 1000, ...change });
    expect(response).toMatchObject({ ok: false, error: 'invalid' });
  });

  it('a locked list refuses encrypt and open', async () => {
    const { files } = await encrypt(w, [file('a.txt', 'a')]);
    ok(await w.ext({ type: 'lock' }));
    expect(await w.page({ type: 'zt:encryptFinanceFiles', operation: 'Attach', branchKey: null, branchName: '', maxBytes: 1000 })).toEqual({ refused: 'locked' });
    expect(await w.page({ type: 'zt:openFinanceFile', ...files[0] })).toEqual({ refused: 'locked' });
  });

  it('a changed ciphertext is refused as invalid', async () => {
    const { files } = await encrypt(w, [file('a.txt', 'a')]);
    const bytes = fromBase64(files[0].ciphertext);
    bytes[0] = bytes[0]! ^ 1;
    expect(await w.page({ type: 'zt:openFinanceFile', ...files[0], ciphertext: toBase64(bytes) })).toMatchObject({ ok: false, error: 'invalid' });
  });
});

describe('the key file and the backup', () => {
  it(
    'a key file exported on one computer, with its code, lets a second computer open the files; the export needs a recent check',
    async () => {
      const a = world();
      await setUp(a);
      const { files, newKey } = await encrypt(a, [file('receipt.txt', 'paid')]);
      a.clock.t += 10 * 60_000;
      expect(await a.ext({ type: 'exportKeyFile', keyId: newKey.keyId })).toMatchObject({ ok: false, error: 'check-needed' });
      ok(await a.ext({ type: 'check', secret: { type: 'password', password: PASSWORD } }));
      const exported = ok(await a.ext({ type: 'exportKeyFile', keyId: newKey.keyId }));
      expect(exported.fileName).toBe(`branch-file-key-${newKey.keyId}.ztkey`);

      const b = world();
      await setUp(b);
      expect(await b.ext({ type: 'importKeyFile', text: exported.text, code: 'WRONG-CODE' })).toMatchObject({ ok: false, error: 'wrong-secret' });
      const imported = ok(await b.ext({ type: 'importKeyFile', text: exported.text, code: exported.code }));
      expect(imported.key).toMatchObject({ keyId: newKey.keyId, fingerprint: newKey.fingerprint, branchName: 'Canterbury', inBackup: false });
      const pending = b.page({ type: 'zt:openFinanceFile', ...files[0] });
      const { requestId } = await openedWindow(b, 1);
      expect(ok(await b.ext({ type: 'zt:takeSavedFile', requestId })).file.name).toBe('receipt.txt');
      expect(await pending).toEqual({ saved: true });
    },
    SLOW,
  );

  it(
    'a backup holds the key: after the export the key reads "in your backup", and an import on a second computer brings it',
    async () => {
      const a = world();
      await setUp(a);
      const { newKey } = await encrypt(a, [file('receipt.txt', 'paid')]);
      expect(ok(await a.ext({ type: 'getFileKeys' })).keys).toEqual([expect.objectContaining({ keyId: newKey.keyId, inBackup: false })]);
      a.clock.t += 1000;
      const backup = ok(await a.ext({ type: 'exportBackup' }));
      expect(ok(await a.ext({ type: 'getFileKeys' })).keys).toEqual([expect.objectContaining({ keyId: newKey.keyId, inBackup: true })]);

      const b = world();
      await setUp(b);
      ok(await b.ext({ type: 'importBackup', text: backup.text, secret: { type: 'password', password: PASSWORD } }));
      expect(ok(await b.ext({ type: 'getFileKeys' })).keys).toEqual([expect.objectContaining({ keyId: newKey.keyId, fingerprint: newKey.fingerprint })]);
    },
    SLOW,
  );

  it('openLocalFinanceFile opens an envelope saved on this computer', async () => {
    const w = world();
    await setUp(w);
    const { files } = await encrypt(w, [file('a.txt', 'local')]);
    const opened = ok(await w.ext({ type: 'openLocalFinanceFile', text: JSON.stringify(files[0]) }));
    expect(opened.file.name).toBe('a.txt');
    expect(await w.ext({ type: 'openLocalFinanceFile', text: 'not json' })).toMatchObject({ ok: false, error: 'bad-file' });
    expect(await w.ext({ type: 'openLocalFinanceFile', text: JSON.stringify({ ...files[0], keyId: 'K-ZZZZZZ' }) })).toMatchObject({ ok: false, error: 'no-key' });
  }, SLOW);
});

describe('fill names through the worker (board Z6)', () => {
  it('previewFillCsv and fillCsv use the donors in the list', async () => {
    const w = world();
    await setUp(w);
    const pending = w.page({ type: 'zt:enterDonor' });
    const { requestId } = await openedWindow(w, 1);
    ok(await w.ext({ type: 'zt:resolveDonor', requestId, decision: 'save', name: 'Jane Example', address: '1 High Street' }));
    const { code } = await pending;
    const csv = `Donor,Amount\n${code},600.00\nD-NOPE1,5.00\n`;
    expect(ok(await w.ext({ type: 'previewFillCsv', text: csv })).counts).toEqual({ codeCount: 2, foundCount: 1, notFoundCount: 1 });
    const { result } = ok(await w.ext({ type: 'fillCsv', text: csv, fields: ['name', 'address', 'not-a-field'] }));
    expect(result.text).toBe('Donor,Amount,Address\nJane Example,600.00,1 High Street\nD-NOPE1,5.00,\n');
  }, SLOW);
});

describe('the folder export (boards F8, F9)', () => {
  let w: World;
  beforeEach(async () => {
    w = world();
    await setUp(w);
  }, SLOW);

  async function startExport(fill = true) {
    const started = w.page({ type: 'zt:startFinanceBulkExport', label: 'Finance files 2026', fileCount: 1, fileBytes: 100, csvCount: 1 });
    const count = w.chrome.windowsCreated.length + 1;
    const { requestId, page, windowId } = await openedWindow(w, count);
    expect(page).toBe('export.html');
    expect(await view(w, requestId)).toEqual({ kind: 'export', origin: ORIGIN, label: 'Finance files 2026', fileCount: 1, fileBytes: 100, csvCount: 1 });
    const port = exportPort(requestId);
    expect(w.bg.onCeremonyPort(port as never)).toBeUndefined();
    ok(await w.ext({ type: 'zt:exportReady', requestId, fill }));
    expect(await started).toEqual({ ready: true });
    return { port, requestId, windowId };
  }

  it('each file is decrypted and each CSV filled, then handed to the window; finish reports the counts', async () => {
    const donor = w.page({ type: 'zt:enterDonor' });
    const opened = await openedWindow(w, 1);
    ok(await w.ext({ type: 'zt:resolveDonor', requestId: opened.requestId, decision: 'save', name: 'Jane Example' }));
    const { code } = await donor;
    const { files } = await encrypt(w, [file('receipt-tesco.pdf', 'tesco')]);
    const { port } = await startExport();

    expect(await w.page({ type: 'zt:financeBulkExportFile', ...files[0] })).toEqual({ saved: true });
    expect(await w.page({ type: 'zt:financeBulkExportCsv', fileName: 'donations.csv', csv: `Donor\n${code}\n` })).toEqual({ saved: true });
    expect(await w.page({ type: 'zt:finishFinanceBulkExport', failedCount: 0 })).toEqual({ saved: true });

    expect(port.received.map((m) => m.kind)).toEqual(['file', 'file', 'done']);
    const [pdf, csv, done] = port.received as [any, any, any];
    expect(pdf.name).toBe('receipt-tesco.pdf');
    expect(new TextDecoder().decode(fromBase64(pdf.data))).toBe('tesco');
    expect(csv.name).toBe('donations.csv');
    expect(new TextDecoder().decode(fromBase64(csv.data))).toBe('Donor\nJane Example\n');
    expect(done).toMatchObject({ fileCount: 1, csvCount: 1, failedCount: 0, filled: true });
    // The export is over: a later file is refused.
    expect(await w.page({ type: 'zt:financeBulkExportFile', ...files[0] })).toEqual({ refused: 'denied' });
  }, SLOW);

  it('with the box not ticked the CSV goes to the folder as it came', async () => {
    const { port } = await startExport(false);
    expect(await w.page({ type: 'zt:financeBulkExportCsv', fileName: 'd.csv', csv: 'Donor\nD-4M8QX\n' })).toEqual({ saved: true });
    expect(new TextDecoder().decode(fromBase64((port.received[0] as any).data))).toBe('Donor\nD-4M8QX\n');
  });

  it('a file the window could not write is reported as invalid with its reason', async () => {
    const { port } = await startExport();
    port.autoAck = false;
    const pending = w.page({ type: 'zt:financeBulkExportCsv', fileName: 'd.csv', csv: 'a\n' });
    await vi.waitFor(() => expect(port.received).toHaveLength(1));
    port.reply({ id: port.received[0]!.id, ok: false, error: 'The disk is full.' });
    expect(await pending).toMatchObject({ ok: false, error: 'invalid', message: 'The disk is full.' });
  });

  it('Cancel, or closing the window, ends the export: a file waiting and every later file are refused', async () => {
    const { port, windowId } = await startExport();
    port.autoAck = false;
    const waiting = w.page({ type: 'zt:financeBulkExportCsv', fileName: 'd.csv', csv: 'a\n' });
    await vi.waitFor(() => expect(port.received).toHaveLength(1));
    w.bg.onWindowRemoved(windowId);
    expect(await waiting).toEqual({ refused: 'denied' });
    expect(await w.page({ type: 'zt:finishFinanceBulkExport', failedCount: 0 })).toEqual({ refused: 'denied' });

    const again = await startExport();
    ok(await w.ext({ type: 'zt:cancelExport', requestId: again.requestId }));
    expect(await w.page({ type: 'zt:financeBulkExportCsv', fileName: 'd.csv', csv: 'a\n' })).toEqual({ refused: 'denied' });
  });

  it('a page that starts no export cannot send files, and a second export while files are written is busy and brings the window to the front', async () => {
    expect(await w.page({ type: 'zt:financeBulkExportCsv', fileName: 'd.csv', csv: 'a\n' })).toEqual({ refused: 'denied' });
    const { windowId } = await startExport();
    expect(await w.page({ type: 'zt:startFinanceBulkExport', label: 'x', fileCount: 0, fileBytes: 0, csvCount: 0 })).toEqual({ refused: 'busy' });
    expect(w.chrome.windowsUpdated).toEqual([{ windowId, updateInfo: { focused: true, state: 'normal' } }]);
    expect(w.chrome.windowsRemoved).toEqual([]);
    expect(await w.page({ type: 'zt:financeBulkExportCsv', fileName: 'd.csv', csv: 'a\n' })).toEqual({ saved: true });
  });

  describe('before the admin presses Start (#4464)', () => {
    const EXPORT = { type: 'zt:startFinanceBulkExport', label: 'Finance records 2026-12-01 to 2026-12-31', fileCount: 1, fileBytes: 100, csvCount: 2 };

    it('the same export brings the open window to the front, and Start answers the newer request', async () => {
      const first = w.page(EXPORT);
      const { requestId, windowId } = await openedWindow(w, 1);
      const second = w.page(EXPORT);
      expect(await first).toEqual({ refused: 'denied' });
      expect(w.chrome.windowsUpdated).toEqual([{ windowId, updateInfo: { focused: true, state: 'normal' } }]);
      expect(w.chrome.windowsCreated).toHaveLength(1);
      expect(w.bg.onCeremonyPort(exportPort(requestId) as never)).toBeUndefined();
      ok(await w.ext({ type: 'zt:exportReady', requestId, fill: true }));
      expect(await second).toEqual({ ready: true });
    });

    it.each([
      ['label', { label: 'Finance records 2026-11-01 to 2026-12-31' }],
      ['file count', { fileCount: 2 }],
      ['file size', { fileBytes: 200 }],
      ['CSV count', { csvCount: 1 }],
      ['page origin', { origin: 'https://other.example.org' }],
    ])('another %s closes the open window, denies the older request and opens the new export', async (_name, change) => {
      const first = w.page(EXPORT);
      const opened = await openedWindow(w, 1);
      const second = w.page({ ...EXPORT, ...change });
      expect(await first).toEqual({ refused: 'denied' });
      const next = await openedWindow(w, 2);
      expect(w.chrome.windowsRemoved).toEqual([opened.windowId]);
      expect(await view(w, next.requestId)).toMatchObject(change);
      expect(await w.ext({ type: 'zt:getFinanceRequest', requestId: opened.requestId })).toMatchObject({ ok: false, error: 'not-found' });
      w.bg.onWindowRemoved(opened.windowId);
      w.bg.onWindowRemoved(next.windowId);
      expect(await second).toEqual({ refused: 'denied' });
    });

    it('a locked list refuses the newer export and leaves the open window as it is', async () => {
      const first = w.page(EXPORT);
      const opened = await openedWindow(w, 1);
      ok(await w.ext({ type: 'lock' }));
      expect(await w.page({ ...EXPORT, csvCount: 1 })).toEqual({ refused: 'locked' });
      expect(w.chrome.windowsRemoved).toEqual([]);
      w.bg.onWindowRemoved(opened.windowId);
      expect(await first).toEqual({ refused: 'denied' });
    });

    it('an export window replaced before its id arrives closes as soon as the id arrives', async () => {
      w.chrome.holdCreate = true;
      const first = w.page(EXPORT);
      await vi.waitFor(() => expect(w.chrome.heldCreates).toHaveLength(1));
      void w.page({ ...EXPORT, csvCount: 1 });
      expect(await first).toEqual({ refused: 'denied' });
      await vi.waitFor(() => expect(w.chrome.heldCreates).toHaveLength(2));
      w.chrome.heldCreates[0]!();
      await vi.waitFor(() => expect(w.chrome.windowsRemoved).toEqual([1]));
      w.chrome.heldCreates[1]!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(w.chrome.windowsRemoved).toEqual([1]);
    });
  });

  it('a window closed before the admin chose the folder gives the page denied', async () => {
    const started = w.page({ type: 'zt:startFinanceBulkExport', label: 'x', fileCount: 0, fileBytes: 0, csvCount: 0 });
    const { windowId } = await openedWindow(w, 1);
    w.bg.onWindowRemoved(windowId);
    expect(await started).toEqual({ refused: 'denied' });
  });

  it('a start with a count that is not a whole number is invalid', async () => {
    expect(await w.page({ type: 'zt:startFinanceBulkExport', label: 'x', fileCount: -1, fileBytes: 0, csvCount: 0 })).toMatchObject({ ok: false, error: 'invalid' });
  });
});
