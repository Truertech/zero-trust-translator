/**
 * The encrypt window (boards F2 and F6, RestoreMemberEngagement #4407). The
 * admin picks the receipts here, with this window's own file picker, so the
 * platform page never holds the plain bytes. Encrypt hands the files to the
 * worker, which encrypts each one to the branch file key and gives the page
 * the ciphertext and a file code.
 *
 * When the branch has a key this computer does not hold, the window shows
 * board F6: import the key file, or import a backup that has the key.
 */
import { backupWarning, fileSizeLabel, keyFileImportForm, keyRow, mintNote, openPopupScreen, readFileBase64, windowHeader, windowTitle } from './finance-ui';
import { FINANCE_PORT, type FinanceRequestView, type WindowFile } from './messages';
import { RequestFailed, call, h } from './ui';

type EncryptView = Extract<FinanceRequestView, { kind: 'encrypt' }>;

function readRequestId(): string | null {
  return new URLSearchParams(location.search).get('requestId');
}

function renderError(root: HTMLElement, message: string): void {
  root.replaceChildren(h('div', { class: 'screen' }, h('div', { class: 'body' }, h('p', { class: 'err', role: 'alert' }, message))));
}

function cancelButton(requestId: string, error: HTMLElement): HTMLButtonElement {
  const cancel = h('button', { class: 'btn', type: 'button', testid: 'zt-encrypt-cancel' }, 'Cancel');
  cancel.addEventListener('click', () => {
    cancel.disabled = true;
    call({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'cancel' }).catch((caught: unknown) => {
      cancel.disabled = false;
      error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Close this window.';
    });
  });
  return cancel;
}

/** Board F6: the branch has a file key, and this computer does not hold it. Closing the window cancels the request. */
function renderNoKey(root: HTMLElement, requestId: string, request: EncryptView): void {
  const key = request.branchKey ? `${request.branchKey.keyId} · ${request.branchKey.fingerprint}` : '';
  const branch = request.branchName !== '' ? `${request.branchName} branch` : 'This branch';
  root.replaceChildren(
    h(
      'div',
      { class: 'screen tint', testid: 'zt-encrypt-no-key' },
      windowHeader('Branch file key'),
      h(
        'div',
        { class: 'wbody' },
        h(
          'div',
          { class: 'amber alert', role: 'alert' },
          h('strong', {}, 'No branch file key on this computer'),
          h('span', {}, `${branch} already has key `, h('span', { testid: 'zt-encrypt-branch-key' }, key), '.'),
        ),
        keyFileImportForm(() => void load(root, requestId)),
        h('button', { class: 'btn wide', type: 'button', testid: 'zt-encrypt-import-backup', onclick: () => openPopupScreen('#import') }, 'Import a backup that has the key'),
      ),
    ),
  );
}

/** Board F2: choose the files and encrypt them. */
function renderChoose(root: HTMLElement, requestId: string, request: EncryptView): void {
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-encrypt-error', style: 'margin:0' });
  const input = h('input', { type: 'file', multiple: true, testid: 'zt-encrypt-file', class: 'hidden' });
  const list = h('div', { class: 'card', testid: 'zt-encrypt-files' });
  const encrypt = h('button', { class: 'btn pri', type: 'button', testid: 'zt-encrypt-encrypt', disabled: true }, 'Encrypt and add');
  let chosen: File[] = [];

  const draw = (): void => {
    list.replaceChildren(
      ...chosen.map((file) =>
        h(
          'div',
          { class: 'r', testid: 'zt-encrypt-chosen' },
          h('span', { class: 'nm' }, file.name),
          h('span', { class: file.size > request.maxBytes ? 'sz err' : 'sz' }, fileSizeLabel(file.size)),
        ),
      ),
    );
    const tooBig = chosen.find((file) => file.size > request.maxBytes);
    error.textContent = tooBig ? `${tooBig.name} is over the ${fileSizeLabel(request.maxBytes)} limit.` : '';
    encrypt.disabled = chosen.length === 0 || tooBig !== undefined;
  };
  input.addEventListener('change', () => {
    chosen = [...(input.files ?? [])];
    draw();
  });
  encrypt.addEventListener('click', () => {
    void (async () => {
      encrypt.disabled = true;
      error.textContent = '';
      try {
        const files: WindowFile[] = await Promise.all(chosen.map(async (file) => ({ name: file.name, type: file.type, data: await readFileBase64(file) })));
        // The worker closes this window once the files are encrypted.
        await call({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'encrypt', files });
      } catch (caught) {
        error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Try again, or close this window.';
        encrypt.disabled = false;
      }
    })();
  });

  const keyLine = request.heldKey
    ? keyRow('Branch file key', `${request.heldKey.keyId} · ${request.heldKey.fingerprint}`, 'zt-encrypt-key')
    : h('div', { class: 'kv', testid: 'zt-encrypt-new-key' }, h('span', {}, 'This is the first file for this branch. The Translator makes the branch file key now.'));

  root.replaceChildren(
    h(
      'div',
      { class: 'screen tint', testid: 'zt-encrypt' },
      windowHeader(),
      h(
        'div',
        { class: 'wbody' },
        windowTitle('Add encrypted files', request.origin, request.operation, 'zt-encrypt-operation'),
        h('button', { class: 'btn dashed', type: 'button', testid: 'zt-encrypt-choose', onclick: () => input.click() }, 'Choose files'),
        input,
        list,
        keyLine,
        backupWarning(request.lastBackupAt, () => openPopupScreen('#export')),
        error,
        mintNote('The page gets the encrypted files only. File names are encrypted too.'),
      ),
      h('div', { class: 'actions' }, cancelButton(requestId, error), encrypt),
    ),
  );
}

async function load(root: HTMLElement, requestId: string): Promise<void> {
  try {
    const { request } = await call<{ request: FinanceRequestView }>({ type: 'zt:getFinanceRequest', requestId });
    if (request.kind !== 'encrypt') throw new Error('wrong window');
    if (request.branchKey && !request.heldKey) renderNoKey(root, requestId, request);
    else renderChoose(root, requestId, request);
  } catch (error) {
    renderError(root, error instanceof RequestFailed ? error.message : 'This request is no longer open. Close this window.');
  }
}

function render(): void {
  const root = document.getElementById('app') as HTMLElement;
  const requestId = readRequestId();
  if (!requestId) {
    renderError(root, 'This window was opened without a request. Close it.');
    return;
  }
  chrome.runtime.connect({ name: FINANCE_PORT });
  void load(root, requestId);
}

render();
