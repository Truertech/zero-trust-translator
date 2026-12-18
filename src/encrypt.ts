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
import { backupWarning, fileSizeLabel, keyFileImportForm, keyRow, openPopupTab, readFileBase64 } from './finance-ui';
import { FINANCE_PORT, type FinanceRequestView, type WindowFile } from './messages';
import { RequestFailed, call, h, svg } from './ui';

type EncryptView = Extract<FinanceRequestView, { kind: 'encrypt' }>;

function readRequestId(): string | null {
  return new URLSearchParams(location.search).get('requestId');
}

function renderError(root: HTMLElement, message: string): void {
  root.replaceChildren(h('div', { class: 'screen' }, h('div', { class: 'body' }, h('p', { class: 'err', role: 'alert' }, message))));
}

function header(request: EncryptView): HTMLElement {
  return h('div', { class: 'hd' }, h('div', { class: 'ttl' }, request.origin));
}

function cancelButton(requestId: string, error: HTMLElement): HTMLButtonElement {
  const cancel = h('button', { class: 'btn big', type: 'button', testid: 'zt-encrypt-cancel' }, 'Cancel');
  cancel.addEventListener('click', () => {
    cancel.disabled = true;
    call({ type: 'zt:resolveFinanceEncrypt', requestId, decision: 'cancel' }).catch((caught: unknown) => {
      cancel.disabled = false;
      error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Close this window.';
    });
  });
  return cancel;
}

/** Board F6: the branch has a file key, and this computer does not hold it. */
function renderNoKey(root: HTMLElement, requestId: string, request: EncryptView): void {
  const error = h('p', { class: 'err', role: 'alert', style: 'margin:0' });
  root.replaceChildren(
    h(
      'div',
      { class: 'screen allow', testid: 'zt-encrypt-no-key' },
      header(request),
      h(
        'div',
        { class: 'body' },
        h('p', { class: 'allow-lead' }, 'This computer does not have the branch file key'),
        keyRow('Key', request.branchKey ? `${request.branchKey.keyId} · ${request.branchKey.fingerprint}` : '', 'zt-encrypt-key'),
        request.branchName !== '' && keyRow('Branch', request.branchName),
        h('div', { class: 'note' }, svg('info', 18), h('span', {}, 'Another admin of the branch made this key. Ask them for the key file and its code, or import a backup that has the key.')),
        keyFileImportForm(() => void load(root, requestId)),
        h('button', { class: 'btn', type: 'button', testid: 'zt-encrypt-import-backup', onclick: () => openPopupTab('#import') }, svg('upload'), 'Import a backup that has the key'),
        error,
      ),
      h('div', { class: 'actions' }, cancelButton(requestId, error)),
    ),
  );
}

/** Board F2: choose the files and encrypt them. */
function renderChoose(root: HTMLElement, requestId: string, request: EncryptView): void {
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-encrypt-error', style: 'margin:0' });
  const input = h('input', { type: 'file', multiple: true, testid: 'zt-encrypt-file', class: 'hidden' });
  const list = h('div', { class: 'fin-files', testid: 'zt-encrypt-files' });
  const encrypt = h('button', { class: 'btn pri big', type: 'button', testid: 'zt-encrypt-encrypt', disabled: true }, svg('lock', 16), 'Encrypt and upload');
  let chosen: File[] = [];

  const draw = (): void => {
    list.replaceChildren(
      ...chosen.map((file) =>
        h(
          'div',
          { class: 'filebox', testid: 'zt-encrypt-chosen' },
          svg('file', 18),
          h('span', { class: 'nm' }, file.name),
          h('span', { class: file.size > request.maxBytes ? 'meta err' : 'meta', style: 'margin-left:auto' }, fileSizeLabel(file.size)),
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
    : h('div', { class: 'note', testid: 'zt-encrypt-new-key' }, svg('info', 18), h('span', {}, 'This is the first file for this branch. The Translator makes the branch file key now.'));

  root.replaceChildren(
    h(
      'div',
      { class: 'screen allow', testid: 'zt-encrypt' },
      header(request),
      h(
        'div',
        { class: 'body' },
        h('p', { class: 'allow-lead' }, 'Encrypt files on this computer for the operation'),
        h('div', { class: 'allow-op', testid: 'zt-encrypt-operation' }, svg('fileLock', 18), h('span', {}, request.operation)),
        request.branchName !== '' && keyRow('Branch', request.branchName),
        keyLine,
        h('button', { class: 'btn', type: 'button', testid: 'zt-encrypt-choose', onclick: () => input.click() }, svg('upload'), 'Choose files'),
        input,
        list,
        backupWarning(request.lastBackupAt, () => openPopupTab('#export')),
        error,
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
