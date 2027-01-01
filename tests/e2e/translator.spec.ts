import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { readBadge, readRenderedName } from './helpers/cdp-shadow';
import { expect, launch, test } from './fixtures/extension';
import { WALLED_DEV_KEY_PATH } from './global-setup';
import type { EncryptForSendResult, ListCodesResult, Request, SendBatch } from '../../src/messages';

const PEOPLE_CSV = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'people.csv');
const PASSWORD = 'violet harbour lantern 47';
const LOCKED_TEXT = 'Zero Trust Translator is locked · Unlock';

async function openPopup(context: BrowserContext, extensionId: string): Promise<Page> {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  return popup;
}

/** First start: sets up the list with a password. Returns the recovery code. */
async function setUpWithPassword(popup: Page): Promise<string> {
  await popup.getByTestId('zt-setup-password').click();
  await popup.getByTestId('zt-password-new').fill(PASSWORD);
  await popup.getByTestId('zt-password-again').fill(PASSWORD);
  await popup.getByTestId('zt-setup-continue').click();
  const code = (await popup.getByTestId('zt-recovery-code').innerText()).replace(/\s+/g, '');
  await expect(popup.getByTestId('zt-finish')).toBeDisabled();
  await popup.getByTestId('zt-recovery-saved').check();
  await popup.getByTestId('zt-finish').click();
  await expect(popup.getByTestId('zt-recovery-code')).toHaveCount(0);
  return code;
}

async function importPeople(popup: Page): Promise<void> {
  await popup.getByTestId('zt-import').click();
  await popup.getByTestId('zt-import-file').setInputFiles(PEOPLE_CSV);
  await expect(popup.getByTestId('zt-import-result')).toBeVisible();
  await popup.getByTestId('zt-import-done').click();
  await expect(popup.getByTestId('zt-main')).toBeVisible();
}

async function setUpWithPeople(context: BrowserContext, extensionId: string): Promise<Page> {
  const popup = await openPopup(context, extensionId);
  await setUpWithPassword(popup);
  await importPeople(popup);
  return popup;
}

async function storageLocal(worker: Worker): Promise<string> {
  return worker.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
}

test.describe('first start', () => {
  test('the popup offers no import and no list before setup ends', async ({ context, extensionId }) => {
    const popup = await openPopup(context, extensionId);

    await expect(popup.getByTestId('zt-setup')).toBeVisible();
    await expect(popup.getByTestId('zt-import')).toHaveCount(0);
    await expect(popup.getByTestId('zt-list')).toHaveCount(0);
  });

  test('a v0.1.0 list is encrypted at setup and the plain key is removed', async ({ context, extensionId, serviceWorker }) => {
    await serviceWorker.evaluate(() => chrome.storage.local.set({ 'zt-people-v1': { macc1: 'Jane Example' } }));
    const popup = await openPopup(context, extensionId);
    await setUpWithPassword(popup);
    await expect(popup.getByTestId('zt-main')).toBeVisible();
    await expect(popup.getByTestId('zt-count')).toContainText('1');

    const page = await context.newPage();
    await page.goto('/page.html');
    await expect.poll(() => readRenderedName(page, 'macc1')).toBe('Jane Example');
    const local = await storageLocal(serviceWorker);
    expect(local).not.toContain('Jane');
    expect(local).not.toContain('zt-people-v1');
  });
});

test.describe('content script', () => {
  test('draws the real name over a marker in the list, case-insensitively, and shows the badge', async ({ context, extensionId }) => {
    await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');

    await expect.poll(() => readRenderedName(page, 'macc1')).toBe('Jane Example');
    await expect.poll(() => readRenderedName(page, 'MACC2')).toBe('John Doe');
    await expect.poll(() => readBadge(page)).toEqual({ state: 'unlocked', text: 'Names shown by Zero Trust Translator · 2 of 2 on this page' });
  });

  test('replaces a marker added to the page after it loaded', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await popup.getByTestId('zt-add').click();
    await popup.getByTestId('zt-add-username').fill('macc3');
    await popup.getByTestId('zt-add-email').fill('macc3@example.org');
    await popup.getByTestId('zt-add-save').click();

    const page = await context.newPage();
    await page.goto('/page.html');
    await page.getByTestId('add-marker-button').click();

    // A person with no name is not drawn: the marker keeps the page's text.
    await expect.poll(() => readBadge(page)).toEqual({ state: 'unlocked', text: 'Names shown by Zero Trust Translator · 2 of 3 on this page' });
    expect(await readRenderedName(page, 'macc3')).toBeUndefined();
    await expect(page.getByTestId('marker-macc3')).toHaveText('Macc3');
  });

  test("the page's own script cannot read the name through innerText, outerHTML or a capture-phase window listener", async ({ context, extensionId }) => {
    await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    await expect.poll(() => readRenderedName(page, 'macc1')).toBe('Jane Example');

    const innerText = await page.evaluate(() => document.documentElement.innerText);
    const outerHtml = await page.evaluate(() => document.documentElement.outerHTML);
    const captured = await page.evaluate(() => window.__capturedMessages);
    const shadow = await page.getByTestId('marker-macc1').evaluate((el) => el.shadowRoot);

    expect(innerText).not.toContain('Jane Example');
    expect(outerHtml).not.toContain('Jane Example');
    expect(JSON.stringify(captured)).not.toContain('Jane Example');
    expect(shadow).toBeNull();
  });
});

test.describe('lock and unlock', () => {
  test('Lock hides the names on an open tab with no reload, and the password brings them back', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    await expect.poll(() => readRenderedName(page, 'macc1')).toBe('Jane Example');

    await popup.getByTestId('zt-lock').click();
    await expect(popup.getByTestId('zt-locked')).toBeVisible();
    await expect.poll(() => readRenderedName(page, 'macc1')).toBeUndefined();
    await expect(page.getByTestId('marker-macc1')).toHaveText('Macc1');
    await expect.poll(() => readBadge(page)).toEqual({ state: 'locked', text: LOCKED_TEXT });

    await popup.getByTestId('zt-unlock-password').click();
    await popup.getByTestId('zt-password-field').fill(PASSWORD);
    await popup.getByTestId('zt-password-submit').click();
    await expect(popup.getByTestId('zt-main')).toBeVisible();
    await expect.poll(() => readRenderedName(page, 'macc1')).toBe('Jane Example');
  });

  test('a wrong password says so and the page keeps the username', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await popup.getByTestId('zt-lock').click();
    const page = await context.newPage();
    await page.goto('/page.html');

    await popup.getByTestId('zt-unlock-password').click();
    await popup.getByTestId('zt-password-field').fill('not the password at all');
    await popup.getByTestId('zt-password-submit').click();

    await expect(popup.getByTestId('zt-password-error')).toHaveText('That password is not right');
    await expect.poll(() => readBadge(page)).toEqual({ state: 'locked', text: LOCKED_TEXT });
    expect(await readRenderedName(page, 'macc1')).toBeUndefined();
  });

  test('the list is locked after Chrome closes and opens the same profile', async ({ context, extensionId, userDataDir }) => {
    await setUpWithPeople(context, extensionId);
    await context.close();

    const reopened = await launch(userDataDir);
    try {
      const page = await reopened.newPage();
      await page.goto('/page.html');
      await expect.poll(() => readBadge(page)).toEqual({ state: 'locked', text: LOCKED_TEXT });
      const popup = await openPopup(reopened, extensionId);
      await expect(popup.getByTestId('zt-locked')).toBeVisible();
    } finally {
      await reopened.close();
    }
  });

  test('the recovery code unlocks the list', async ({ context, extensionId }) => {
    const popup = await openPopup(context, extensionId);
    const code = await setUpWithPassword(popup);
    await importPeople(popup);
    await popup.getByTestId('zt-lock').click();

    await popup.getByTestId('zt-unlock-recovery').click();
    await popup.getByTestId('zt-recovery-field').fill(code.toLowerCase());
    await popup.getByTestId('zt-password-submit').click();

    await expect(popup.getByTestId('zt-main')).toBeVisible();
  });
});

test.describe('storage and network', () => {
  test('chrome.storage.local holds no name after an import', async ({ context, extensionId, serviceWorker }) => {
    await setUpWithPeople(context, extensionId);

    const local = await storageLocal(serviceWorker);
    expect(local).not.toContain('Jane');
    expect(local).not.toContain('John');
    expect(local).not.toContain('zt-people-v1');
  });

  test('an export straight after unlock saves an encrypted file with no name in it', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await popup.getByTestId('zt-export').click();
    await expect(popup.getByTestId('zt-reauth')).toHaveCount(0);

    const [download] = await Promise.all([popup.waitForEvent('download'), popup.getByTestId('zt-export-save').click()]);
    expect(download.suggestedFilename()).toMatch(/^zero-trust-translator-\d{4}-\d{2}-\d{2}\.ztbackup$/);
    const text = readFileSync((await download.path())!, 'utf8');
    expect(text).not.toContain('Jane');
  });

  test('with a password only, Export backup names the password and the recovery code, and shows no recovery-only warning', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await popup.getByTestId('zt-export').click();

    await expect(popup.getByTestId('zt-export-opens-with')).toHaveText('Opens with your password or recovery code, on any PC');
    await expect(popup.getByTestId('zt-export-note')).toHaveText('Encrypted on this computer before it is saved.');
    await expect(popup.getByTestId('zt-export-recovery-only')).toHaveCount(0);
    await expect(popup.getByTestId('zt-export-save')).toBeEnabled();
  });

  test('the Security page at #password opens the password form and removes the hash', async ({ context, extensionId }) => {
    await setUpWithPeople(context, extensionId);
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html#password`);

    await expect(options.getByTestId('zt-password-panel')).toBeVisible();
    await expect(options.getByTestId('zt-password-new')).toBeVisible();
    expect(new URL(options.url()).hash).toBe('');
  });

  test('the extension makes no network request', async ({ context, extensionId, baseURL }) => {
    const requests: string[] = [];
    context.on('request', (request) => requests.push(request.url()));
    await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    await expect.poll(() => readRenderedName(page, 'macc1')).toBe('Jane Example');

    const allowed = [new URL(baseURL ?? '').origin, `chrome-extension://${extensionId}`];
    expect(requests.filter((url) => !allowed.some((origin) => url.startsWith(origin)))).toEqual([]);
  });

  test('the Security page shows the version, and the only method cannot be removed', async ({ context, extensionId }) => {
    await setUpWithPeople(context, extensionId);
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);

    await expect(options.getByTestId('zt-version')).toHaveText(/^Zero Trust Translator · v\d+\.\d+\.\d+$/);
    await expect(options.getByTestId('zt-remove-method')).toBeDisabled();
  });
});

// ---- send batch for the walled Lambda --------------------------------------

interface WalledDevKey {
  origin: string;
  keyId: string;
  publicKeySpki: string;
  privateKeyPkcs8: string;
}

let walledPrivateKey: CryptoKey;

test.beforeAll(async () => {
  const walledDevKey = JSON.parse(readFileSync(WALLED_DEV_KEY_PATH, 'utf8')) as WalledDevKey;
  walledPrivateKey = await crypto.subtle.importKey(
    'pkcs8',
    Buffer.from(walledDevKey.privateKeyPkcs8, 'base64'),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );
});

/**
 * Posts one `zt:listCodes`/`zt:encryptForSend` request the way a real app
 * page does: `window.postMessage`, relayed by `content.ts`. A page cannot
 * call `chrome.runtime.sendMessage` itself, only an extension's own script
 * can, which is the whole point of the relay.
 */
function postToTranslator<T>(page: Page, request: Request): Promise<T> {
  return page.evaluate((req) => {
    return new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      function onMessage(event: MessageEvent): void {
        const data = event.data as { source?: string; requestId?: string; response?: unknown } | null;
        if (event.source !== window || event.origin !== location.origin || data?.source !== 'zero-trust-translator-extension' || data.requestId !== requestId) {
          return;
        }
        window.removeEventListener('message', onMessage);
        resolve(data.response);
      }
      window.addEventListener('message', onMessage);
      window.postMessage({ source: 'zero-trust-translator-page', requestId, request: req }, location.origin);
    });
  }, request) as Promise<T>;
}

/** The code `zt:listCodes` minted for each of the given usernames. */
async function codesFor(page: Page, usernames: string[]): Promise<Record<string, string>> {
  const result = await postToTranslator<ListCodesResult>(page, { type: 'zt:listCodes' });
  if (!('codes' in result)) {
    throw new Error(`zt:listCodes refused: ${result.refused}`);
  }
  const byUsername = new Map(result.codes.map((c) => [c.username, c.code]));
  const codes: Record<string, string> = {};
  for (const username of usernames) {
    const code = byUsername.get(username);
    if (!code) {
      throw new Error(`no code for ${username}`);
    }
    codes[username] = code;
  }
  return codes;
}

function b64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'base64'));
}

/** Opens the batch with the dev walled private key, the same way the walled Lambda would. */
async function decryptBatch(batch: SendBatch): Promise<{ token: string; timestamp: string; rows: { code: string; phone: string; firstName: string }[] }> {
  const rawAesKey = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, walledPrivateKey, b64ToBytes(batch.wrappedKey));
  const aesKey = await crypto.subtle.importKey('raw', rawAesKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(batch.iv) }, aesKey, b64ToBytes(batch.ciphertext));
  return JSON.parse(new TextDecoder().decode(plaintext));
}

test.describe('send batch', () => {
  test("Allow shows the page's operation wording and the matched count, and encrypts a decryptable batch", async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    const codes = await codesFor(page, ['Macc1', 'Macc2']);

    // The page claims an origin that is not its own: `content.ts` always
    // writes `location.origin` over whatever the page sent, so this must
    // not change the outcome.
    const pending = postToTranslator<EncryptForSendResult>(page, {
      type: 'zt:encryptForSend',
      operation: 'Send SMS messages',
      codes: [codes['Macc1']!, codes['Macc2']!],
      peopleCount: 2,
      origin: 'https://not-this-page.example',
    });

    const allowPage = await context.waitForEvent('page');
    await expect(allowPage.getByTestId('zt-allow-operation')).toHaveText('Send SMS messages');
    await expect(allowPage.getByTestId('zt-allow-count')).toHaveText('2');
    await allowPage.getByTestId('zt-allow-allow').click();

    const result = await pending;
    if (!('batch' in result)) {
      throw new Error(`refused: ${result.refused}`);
    }
    const plaintext = await decryptBatch(result.batch);
    const byCode = (a: { code: string }, b: { code: string }): number => a.code.localeCompare(b.code);
    expect(plaintext.rows.sort(byCode)).toEqual(
      [
        { code: codes['Macc1']!, phone: '+447700900123', firstName: 'Jane' },
        { code: codes['Macc2']!, phone: '+447700900456', firstName: 'John' },
      ].sort(byCode),
    );
    expect(plaintext.token).toMatch(/^[0-9a-f]{64}$/);
    await popup.close();
  });

  test('Allow shows the event invite wording, and Deny refuses with no batch', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    const codes = await codesFor(page, ['Macc1']);

    const pending = postToTranslator<EncryptForSendResult>(page, {
      type: 'zt:encryptForSend',
      operation: 'Send SMS event invites',
      codes: [codes['Macc1']!],
      peopleCount: 1,
      origin: 'http://localhost:4321',
    });
    const allowPage = await context.waitForEvent('page');
    await expect(allowPage.getByTestId('zt-allow-operation')).toHaveText('Send SMS event invites');
    await allowPage.getByTestId('zt-allow-deny').click();

    expect(await pending).toEqual({ refused: 'denied' });
    await popup.close();
  });

  test('a locked list refuses zt:encryptForSend before any Allow window opens', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await popup.getByTestId('zt-lock').click();
    await expect(popup.getByTestId('zt-locked')).toBeVisible();
    const page = await context.newPage();
    await page.goto('/page.html');

    const pagesBefore = context.pages().length;
    const result = await postToTranslator<EncryptForSendResult>(page, {
      type: 'zt:encryptForSend',
      operation: 'Send SMS messages',
      codes: ['ref-anything'],
      peopleCount: 1,
      origin: 'http://localhost:4321',
    });

    expect(result).toEqual({ refused: 'locked' });
    // The locked refusal opens nothing by itself: no Allow window and no
    // unlock window. The page asks for the unlock popup with zt:openUnlock.
    await page.waitForTimeout(500);
    expect(context.pages().length).toBe(pagesBefore);
  });

  test('an origin with no pinned key refuses with no Allow window', async ({ context, extensionId, baseURL }) => {
    await setUpWithPeople(context, extensionId);
    const secondOrigin = new URL(baseURL ?? '').origin.replace(/:(\d+)$/, (_match, digits: string) => `:${Number(digits) + 1}`);
    const otherPage = await context.newPage();
    await otherPage.goto(`${secondOrigin}/page.html`);

    const pagesBefore = context.pages().length;
    const result = await postToTranslator<EncryptForSendResult>(otherPage, {
      type: 'zt:encryptForSend',
      operation: 'Send SMS messages',
      codes: ['ref-anything'],
      peopleCount: 1,
      origin: secondOrigin,
    });

    expect(result).toEqual({ refused: 'unknown-origin' });
    expect(context.pages().length).toBe(pagesBefore);
  });

  test('a code the list does not hold is left out of the batch, and the window shows the matched count', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    const codes = await codesFor(page, ['Macc1']);

    const pending = postToTranslator<EncryptForSendResult>(page, {
      type: 'zt:encryptForSend',
      operation: 'Send SMS messages',
      codes: [codes['Macc1']!, 'ref-not-in-list'],
      peopleCount: 2,
      origin: 'http://localhost:4321',
    });
    const allowPage = await context.waitForEvent('page');
    await expect(allowPage.getByTestId('zt-allow-count')).toHaveText('1');
    await allowPage.getByTestId('zt-allow-allow').click();

    const result = await pending;
    if (!('batch' in result)) {
      throw new Error(`refused: ${result.refused}`);
    }
    const plaintext = await decryptBatch(result.batch);
    expect(plaintext.rows).toEqual([{ code: codes['Macc1']!, phone: '+447700900123', firstName: 'Jane' }]);
    await popup.close();
  });
});

test.describe('NationBuilder import', () => {
  test('adds a person whose email is not in the list, with no username, and the admin then types the username', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    const csv = ['name,address,postcode,area,email,phone,joinDate', 'Nina New,1 New St,NN1 1NN,North,nina@example.org,07700 900007,2020-01-01'].join('\n');

    await popup.getByTestId('zt-import').click();
    await popup.getByTestId('zt-import-file').setInputFiles({ name: 'nationbuilder.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(popup.getByTestId('zt-import-count-new-people-no-username-yet')).toContainText('1');
    await expect(popup.getByTestId('zt-import-new-note')).toContainText('1 email is not in your list');
    await popup.getByTestId('zt-import-review').click();
    await expect(popup.getByTestId('zt-import-change')).toContainText('Nina New');
    await popup.getByTestId('zt-import-confirm').click();
    await expect(popup.getByTestId('zt-result-added')).toContainText('1');
    await popup.getByTestId('zt-import-done').click();

    const added = popup.getByTestId('zt-person').filter({ hasText: 'Nina New' });
    await expect(added).toHaveAttribute('data-username', /^ref-[a-z0-9]{8}$/);
    await added.click();
    await expect(popup.getByTestId('zt-person-username')).toHaveValue('');
    await popup.getByTestId('zt-person-username').fill('Macc9');
    await popup.getByTestId('zt-person-save').click();

    await expect(popup.getByTestId('zt-person').filter({ hasText: 'Nina New' })).toHaveAttribute('data-username', 'Macc9');
  });

  test('reads the NationBuilder id: a new person gets ref-nb<id> as the username, and the Edit screen shows the id', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    const csv = ['name,address,postcode,area,email,phone,joinDate,nationbuilderId', 'Nina New,1 New St,NN1 1NN,North,nina@example.org,07700 900007,2020-01-01,555'].join('\n');

    await popup.getByTestId('zt-import').click();
    await popup.getByTestId('zt-import-file').setInputFiles({ name: 'nationbuilder.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(popup.getByTestId('zt-import-count-new-people-no-username-yet')).toContainText('1');
    await popup.getByTestId('zt-import-review').click();
    await expect(popup.getByTestId('zt-import-change')).toContainText('NationBuilder ID');
    await expect(popup.getByTestId('zt-import-change')).toContainText('555');
    await popup.getByTestId('zt-import-confirm').click();
    await expect(popup.getByTestId('zt-result-added')).toContainText('1');
    await popup.getByTestId('zt-import-done').click();

    const added = popup.getByTestId('zt-person').filter({ hasText: 'Nina New' });
    await expect(added).toHaveAttribute('data-username', 'ref-nb555');
    await added.click();
    await expect(popup.getByTestId('zt-edit')).toContainText('NationBuilder ID');
    await expect(popup.getByTestId('zt-edit')).toContainText('ref-nb555');
  });
});

// ---------------------------------------------------------------- branch finance (RestoreMemberEngagement #4407)

/** Adds a marker to the page, as the platform renders a donor code or a file code. */
async function addMarker(page: Page, id: string): Promise<void> {
  await page.evaluate((markerId) => {
    const span = document.createElement('span');
    span.setAttribute('data-zt-id', markerId);
    span.textContent = markerId.toUpperCase();
    document.body.append(span);
  }, id);
}

/** Saves a donor through the donor window and returns the code the page got. */
async function enterDonor(context: BrowserContext, page: Page, name: string): Promise<string> {
  const pending = postToTranslator<{ code?: string; refused?: string }>(page, { type: 'zt:enterDonor' } as Request);
  const donorWindow = await context.waitForEvent('page');
  await donorWindow.getByTestId('zt-donor-name').fill(name);
  await donorWindow.getByTestId('zt-donor-address').fill('1 High Street');
  await donorWindow.getByTestId('zt-donor-save').click();
  const result = await pending;
  if (!result.code) throw new Error(`zt:enterDonor refused: ${result.refused}`);
  return result.code;
}

test.describe('branch finance', () => {
  test('a list with no people still offers Lock, File keys, Fill in names and the last backup', async ({ context, extensionId }) => {
    const popup = await openPopup(context, extensionId);
    await setUpWithPassword(popup);
    await expect(popup.getByTestId('zt-empty')).toBeVisible();
    await expect(popup.getByTestId('zt-last-backup')).toHaveText('No backup yet');
    await expect(popup.getByTestId('zt-fill-names')).toBeVisible();
    await popup.getByTestId('zt-file-keys').click();
    await expect(popup.getByTestId('zt-file-keys-screen')).toBeVisible();
    await popup.reload();
    await popup.getByTestId('zt-lock').click();
    await expect(popup.getByTestId('zt-locked')).toBeVisible();
  });

  test('a donor typed in the donor window reaches the page as a code only, and the marker shows the name', async ({ context, extensionId }) => {
    await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    const code = await enterDonor(context, page, 'Ada Donor');
    expect(code).toMatch(/^D-[0-9A-Z]{5}$/);
    await addMarker(page, code.toLowerCase());
    await expect.poll(() => readRenderedName(page, code.toLowerCase())).toBe('Ada Donor');
  });

  test('a receipt chosen in the encrypt window reaches the page as ciphertext, and Open saves the real file', async ({ context, extensionId }) => {
    await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    const downloads: Promise<import('@playwright/test').Download | null>[] = [];
    // Only the saved window downloads; the encrypt window closes with no download, so its wait ends as null.
    context.on('page', (opened) => downloads.push(opened.waitForEvent('download').catch(() => null)));

    const pending = postToTranslator<any>(page, { type: 'zt:encryptFinanceFiles', operation: 'Attach receipts to claim', branchKey: null, branchName: 'Canterbury', maxBytes: 1024 } as Request);
    const encryptWindow = await context.waitForEvent('page');
    await expect(encryptWindow.getByTestId('zt-encrypt-operation')).toHaveText('Attach receipts to claim');
    await expect(encryptWindow.getByTestId('zt-encrypt-new-key')).toBeVisible();
    await expect(encryptWindow.getByTestId('zt-finance-backup-warning')).toContainText('No backup yet.');
    await encryptWindow.getByTestId('zt-encrypt-file').setInputFiles({ name: 'receipt-tesco.txt', mimeType: 'text/plain', buffer: Buffer.from('tesco £12.40') });
    await encryptWindow.getByTestId('zt-encrypt-encrypt').click();
    const result = await pending;
    expect(result.newKey.keyId).toMatch(/^K-/);
    expect(result.files).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('tesco');

    const fileCode = result.files[0].fileName as string;
    await addMarker(page, fileCode.toLowerCase());
    await expect.poll(() => readRenderedName(page, fileCode.toLowerCase())).toBe('receipt-tesco.txt');

    const opened = postToTranslator<any>(page, { type: 'zt:openFinanceFile', ...result.files[0] } as Request);
    const savedWindow = await context.waitForEvent('page');
    await expect(savedWindow.getByTestId('zt-saved-name')).toHaveText('receipt-tesco.txt');
    expect(await opened).toEqual({ saved: true });
    const download = (await downloads[downloads.length - 1])!;
    expect(download.suggestedFilename()).toBe('receipt-tesco.txt');
    expect(readFileSync((await download.path())!, 'utf8')).toBe('tesco £12.40');
  });

  test('the folder export writes the decrypted files and the filled CSV into the folder the admin chose', async ({ context, extensionId }) => {
    await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    const code = await enterDonor(context, page, 'Ada Donor');
    const pendingEncrypt = postToTranslator<any>(page, { type: 'zt:encryptFinanceFiles', operation: 'Attach', branchKey: null, branchName: '', maxBytes: 1024 } as Request);
    const encryptWindow = await context.waitForEvent('page');
    await encryptWindow.getByTestId('zt-encrypt-file').setInputFiles({ name: 'receipt.txt', mimeType: 'text/plain', buffer: Buffer.from('paid') });
    await encryptWindow.getByTestId('zt-encrypt-encrypt').click();
    const { files } = await pendingEncrypt;

    const started = postToTranslator<any>(page, { type: 'zt:startFinanceBulkExport', label: 'Finance files 2026', fileCount: 1, fileBytes: 4, csvCount: 1 } as Request);
    const exportWindow = await context.waitForEvent('page');
    await expect(exportWindow.getByTestId('zt-export-counts')).toHaveText('1 file (4 B) and 1 CSV file');
    // The test stands a folder of the origin private file system in for the folder picker.
    await exportWindow.evaluate(() => {
      (window as unknown as { showDirectoryPicker: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker = async () =>
        (await navigator.storage.getDirectory()).getDirectoryHandle('finance-export', { create: true });
    });
    await exportWindow.getByTestId('zt-export-choose').click();
    await expect(exportWindow.getByTestId('zt-export-folder')).toHaveText('finance-export');
    await expect(exportWindow.getByTestId('zt-export-fill')).toBeChecked();
    await exportWindow.getByTestId('zt-export-start').click();
    expect(await started).toEqual({ ready: true });

    expect(await postToTranslator(page, { type: 'zt:financeBulkExportFile', ...files[0] } as Request)).toEqual({ saved: true });
    expect(await postToTranslator(page, { type: 'zt:financeBulkExportCsv', fileName: 'donations.csv', csv: `Donor,Amount\n${code},600.00\n` } as Request)).toEqual({ saved: true });
    expect(await postToTranslator(page, { type: 'zt:finishFinanceBulkExport', failedCount: 0 } as Request)).toEqual({ saved: true });
    await expect(exportWindow.getByTestId('zt-export-summary')).toHaveText('1 file and 1 CSV file in finance-export');

    const written = await exportWindow.evaluate(async () => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('finance-export');
      const out: Record<string, string> = {};
      for (const name of ['receipt.txt', 'donations.csv']) out[name] = await (await (await folder.getFileHandle(name)).getFile()).text();
      return out;
    });
    expect(written).toEqual({ 'receipt.txt': 'paid', 'donations.csv': 'Donor,Amount\nAda Donor,600.00\n' });
  });

  test('the popup shows the backup reminder until a backup is exported, and Fill in names saves a filled copy', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await expect(popup.getByTestId('zt-backup-reminder')).toContainText('No backup yet.');
    const page = await context.newPage();
    await page.goto('/page.html');
    const code = await enterDonor(context, page, 'Ada Donor');

    await popup.reload();
    await popup.getByTestId('zt-fill-names').click();
    await popup.getByTestId('zt-fill-file').setInputFiles({ name: 'ec-report.csv', mimeType: 'text/csv', buffer: Buffer.from(`Donor,Amount\n${code},600.00\nD-NOPE1,1.00\n`) });
    await expect(popup.getByTestId('zt-fill-found-count')).toHaveText('1');
    await expect(popup.getByTestId('zt-fill-missing-count')).toHaveText('1');
    const [download] = await Promise.all([popup.waitForEvent('download'), popup.getByTestId('zt-fill-save').click()]);
    expect(download.suggestedFilename()).toBe('ec-report-filled.csv');
    expect(readFileSync((await download.path())!, 'utf8')).toBe('Donor,Amount,Address\nAda Donor,600.00,1 High Street\nD-NOPE1,1.00,\n');

    await expect(popup.getByTestId('zt-main')).toBeVisible();
    await popup.getByTestId('zt-backup-reminder-export').click();
    await Promise.all([popup.waitForEvent('download'), popup.getByTestId('zt-export-save').click()]);
    await expect(popup.getByTestId('zt-main')).toBeVisible();
    await expect(popup.getByTestId('zt-backup-reminder')).toHaveCount(0);
  });

  test('a key file exported from the key screen opens on a second profile with its code', async ({ context, extensionId, baseURL }) => {
    const popup = await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    const pending = postToTranslator<any>(page, { type: 'zt:encryptFinanceFiles', operation: 'Attach', branchKey: null, branchName: 'Canterbury', maxBytes: 1024 } as Request);
    const encryptWindow = await context.waitForEvent('page');
    await encryptWindow.getByTestId('zt-encrypt-file').setInputFiles({ name: 'r.txt', mimeType: 'text/plain', buffer: Buffer.from('r') });
    await encryptWindow.getByTestId('zt-encrypt-encrypt').click();
    const { newKey } = await pending;

    await popup.reload();
    await popup.getByTestId('zt-file-keys').click();
    await expect(popup.getByTestId('zt-file-key')).toContainText(`${newKey.keyId} · ${newKey.fingerprint}`);
    await expect(popup.getByTestId('zt-file-key-in-backup')).toHaveText('No');
    const [download] = await Promise.all([popup.waitForEvent('download'), popup.getByTestId('zt-export-key-file').click()]);
    const code = (await popup.getByTestId('zt-key-file-code-group').allInnerTexts()).join('');
    const keyFilePath = (await download.path())!;

    const secondDir = mkdtempSync(join(tmpdir(), 'zt-profile-'));
    const second = await launch(secondDir);
    try {
      await setUpWithPassword(await openPopup(second, extensionId));
      // The second computer has no key yet: the encrypt window shows board F6.
      const secondPage = await second.newPage();
      await secondPage.goto(`${baseURL}/page.html`);
      // The request stays open until the profile closes, which rejects it.
      void postToTranslator(secondPage, { type: 'zt:encryptFinanceFiles', operation: 'Attach', branchKey: newKey, branchName: 'Canterbury', maxBytes: 1024 } as Request).catch(() => undefined);
      const noKey = await second.waitForEvent('page');
      await expect(noKey.getByTestId('zt-encrypt-no-key')).toBeVisible();
      // The key file inputs show only after "Import key file".
      await noKey.getByTestId('zt-keyfile-open').click();
      await noKey.getByTestId('zt-keyfile-file').setInputFiles(keyFilePath);
      await noKey.getByTestId('zt-keyfile-code').fill(code);
      await noKey.getByTestId('zt-keyfile-import').click();
      await expect(noKey.getByTestId('zt-encrypt-key')).toHaveText(`${newKey.keyId} · ${newKey.fingerprint}`);
    } finally {
      await second.close();
      rmSync(secondDir, { recursive: true, force: true });
    }
  });
});

test.describe('version and update (RestoreMemberEngagement #4445)', () => {
  const MANIFEST_VERSION: string = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'manifest.json'), 'utf8')).version;

  test('zt:version answers the manifest version through the page relay while the list is locked', async ({ context, extensionId }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await popup.getByTestId('zt-lock').click();
    await expect(popup.getByTestId('zt-locked')).toBeVisible();
    const page = await context.newPage();
    await page.goto('/page.html');

    expect(await postToTranslator(page, { type: 'zt:version' })).toEqual({ version: MANIFEST_VERSION });
  });

  test('after the extension restarts, the open tab gets one answer from the new content script, with no reload', async ({ context, extensionId, serviceWorker }) => {
    await setUpWithPeople(context, extensionId);
    const page = await context.newPage();
    await page.goto('/page.html');
    await expect.poll(() => readRenderedName(page, 'macc1')).toBe('Jane Example');

    // With developer mode off, Chrome disables an unpacked extension when it
    // reloads ("unsupportedDeveloperExtension"), so turn developer mode on first.
    const extensionsPage = await context.newPage();
    await extensionsPage.goto('chrome://extensions/');
    await extensionsPage.evaluate(
      () =>
        new Promise<void>((resolve) =>
          (chrome as unknown as { developerPrivate: { updateProfileConfiguration(update: { inDeveloperMode: boolean }, done: () => void): void } })
            .developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, resolve),
        ),
    );
    await extensionsPage.close();

    // The worker stops inside this call, so the call itself may fail.
    await serviceWorker.evaluate(() => chrome.runtime.reload()).catch(() => undefined);

    // Every answer to one `zt:version` request within `ms`: the old content
    // script must stay silent, and the new one (put back by `onInstalled`)
    // must answer once.
    const answersWithin = (ms: number) =>
      page.evaluate(
        (waitMs) =>
          new Promise<unknown[]>((resolve) => {
            const requestId = crypto.randomUUID();
            const seen: unknown[] = [];
            window.addEventListener('message', (event) => {
              const data = event.data as { source?: string; requestId?: string; response?: unknown } | null;
              if (data?.source === 'zero-trust-translator-extension' && data.requestId === requestId) {
                seen.push(data.response);
              }
            });
            window.postMessage({ source: 'zero-trust-translator-page', requestId, request: { type: 'zt:version' } }, location.origin);
            setTimeout(() => resolve(seen), waitMs);
          }),
        ms,
      );
    // Playwright sends no new `serviceworker` event for a reloaded extension,
    // so the test asks the page until the new content script answers.
    await expect.poll(async () => (await answersWithin(500)).length, { timeout: 20_000 }).toBeGreaterThan(0);
    expect(await answersWithin(2000)).toEqual([{ version: MANIFEST_VERSION }]);
    // The old content script takes back the names it drew.
    await expect.poll(() => readRenderedName(page, 'macc1')).toBeUndefined();
    await expect(page.getByTestId('marker-macc1')).toHaveText('Macc1');
  });
});

test.describe('Translator windows (RestoreMemberEngagement #4478)', () => {
  /** The page of the Translator window that shows `file`: not the tab the test opened itself. */
  async function windowPage(context: BrowserContext, extensionId: string, file: string, tab: Page): Promise<Page> {
    let found: Page | undefined;
    await expect
      .poll(() => {
        found = context.pages().find((p) => p !== tab && p.url().startsWith(`chrome-extension://${extensionId}/${file}`));
        return found !== undefined;
      })
      .toBe(true);
    return found!;
  }

  async function openScreen(tab: Page, page: string, hash?: string): Promise<void> {
    await tab.evaluate(([p, h]) => chrome.runtime.sendMessage({ type: 'openScreen', page: p, hash: h ?? undefined }), [page, hash ?? null] as const);
  }

  async function windowCount(worker: Worker, file: string): Promise<number> {
    return worker.evaluate(async (f) => {
      const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
      return contexts.filter((c) => c.documentUrl?.includes(`/${f}`) && c.windowId !== undefined).length;
    }, file);
  }

  test('"Add a password" with the Security window open shows the password form in that window', async ({ context, extensionId, serviceWorker }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await popup.getByTestId('zt-settings').click();
    const options = await windowPage(context, extensionId, 'options.html', popup);
    await expect(options.getByTestId('zt-options')).toBeVisible();
    await expect(options.getByTestId('zt-password-panel')).toHaveCount(0);

    await openScreen(popup, 'options.html', '#password');

    const shown = await windowPage(context, extensionId, 'options.html', popup);
    await expect(shown.getByTestId('zt-password-panel')).toBeVisible();
    await expect(shown.getByTestId('zt-password-new')).toBeVisible();
    expect(new URL(shown.url()).hash).toBe('');
    expect(await windowCount(serviceWorker, 'options.html')).toBe(1);
  });

  test('"Import a backup" with the popup window open at Export backup shows the import screen in that window', async ({ context, extensionId, serviceWorker }) => {
    const popup = await setUpWithPeople(context, extensionId);
    await openScreen(popup, 'popup.html', '#export');
    const exportWindow = await windowPage(context, extensionId, 'popup.html', popup);
    await expect(exportWindow.getByTestId('zt-export-save')).toBeVisible();

    await openScreen(popup, 'popup.html', '#import');

    const shown = await windowPage(context, extensionId, 'popup.html', popup);
    await expect(shown.getByTestId('zt-import-file')).toBeAttached();
    await expect(shown.getByTestId('zt-export-save')).toHaveCount(0);
    expect(new URL(shown.url()).hash).toBe('');
    expect(await windowCount(serviceWorker, 'popup.html')).toBe(2);
  });
});
