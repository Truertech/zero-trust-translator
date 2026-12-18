/**
 * The export window (boards F8 and F9, RestoreMemberEngagement #4407). The
 * admin picks a folder on this computer. The page then sends each finance
 * file and each CSV report, one at a time; the worker decrypts each file,
 * fills the donor names into each CSV when the box is ticked, and hands it
 * here through the export port, and this window writes it into the folder.
 */
import { fileSizeLabel } from './finance-ui';
import { EXPORT_PORT_PREFIX, type ExportPortMessage, type FinanceRequestView } from './messages';
import { RequestFailed, call, h, plural, svg } from './ui';
import { fromBase64 } from './vault';

type ExportView = Extract<FinanceRequestView, { kind: 'export' }>;

/** The folder picker. Chrome has it; the TypeScript DOM library does not name it. */
type DirectoryPicker = (options?: { mode?: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;

function renderError(root: HTMLElement, message: string): void {
  root.replaceChildren(h('div', { class: 'screen' }, h('div', { class: 'body' }, h('p', { class: 'err', role: 'alert' }, message))));
}

async function exists(folder: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await folder.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

/** `receipt.pdf`, then `receipt (2).pdf`: a file already in the folder is never written over. */
async function freeName(folder: FileSystemDirectoryHandle, name: string, used: Set<string>): Promise<string> {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()) || (await exists(folder, candidate)); n += 1) candidate = `${stem} (${n})${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

async function writeFile(folder: FileSystemDirectoryHandle, name: string, base64: string): Promise<void> {
  const handle = await folder.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(fromBase64(base64));
  await writable.close();
}

function renderDone(root: HTMLElement, folderName: string, message: Extract<ExportPortMessage, { kind: 'done' }>): void {
  root.replaceChildren(
    h(
      'div',
      { class: 'screen allow', testid: 'zt-export-done' },
      h('div', { class: 'hd' }, h('div', { class: 'ttl' }, 'Export finished')),
      h(
        'div',
        { class: 'body' },
        h('div', { class: 'done' }, h('div', { class: 'c' }, svg('check', 18, 2.4)), h('div', { class: 't' }, 'Saved to the folder')),
        h(
          'p',
          { testid: 'zt-export-summary', style: 'margin:0;font-size:14px' },
          `${plural(message.fileCount, 'file', 'files')} and ${plural(message.csvCount, 'CSV file', 'CSV files')} in ${folderName}`,
        ),
        message.filled && h('div', { class: 'note ok' }, svg('check', 18), h('span', {}, 'Donor names are filled into the CSV files.')),
        message.failedCount > 0 &&
          h('div', { class: 'note warn', testid: 'zt-export-failed' }, svg('warning', 18), h('span', {}, `${plural(message.failedCount, 'file', 'files')} could not be exported. Try the export again.`)),
      ),
      h('div', { class: 'actions' }, h('button', { class: 'btn pri big', type: 'button', testid: 'zt-export-close', onclick: () => window.close() }, 'Close')),
    ),
  );
}

function renderChoose(root: HTMLElement, requestId: string, request: ExportView): void {
  const port = chrome.runtime.connect({ name: `${EXPORT_PORT_PREFIX}${requestId}` });
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-export-error', style: 'margin:0' });
  const folderName = h('span', { class: 'nm', testid: 'zt-export-folder' }, 'No folder chosen');
  const fill = h('input', { type: 'checkbox', checked: true, testid: 'zt-export-fill' });
  const progress = h('p', { class: 'step', testid: 'zt-export-progress' });
  const start = h('button', { class: 'btn pri big', type: 'button', testid: 'zt-export-start', disabled: true }, svg('download'), 'Export');
  const cancel = h('button', { class: 'btn big', type: 'button', testid: 'zt-export-cancel' }, 'Cancel');
  const change = h('button', { class: 'btn', type: 'button', testid: 'zt-export-choose', style: 'margin-left:auto' }, 'Choose folder');
  let folder: FileSystemDirectoryHandle | null = null;
  const used = new Set<string>();
  let written = 0;
  const total = request.fileCount + request.csvCount;

  port.onMessage.addListener((raw: unknown) => {
    const message = raw as ExportPortMessage;
    if (message.kind === 'done') {
      renderDone(root, folder?.name ?? '', message);
      port.postMessage({ id: message.id, ok: true });
      return;
    }
    void (async () => {
      try {
        if (!folder) throw new Error('No folder is chosen.');
        await writeFile(folder, await freeName(folder, message.name, used), message.data);
        written += 1;
        progress.textContent = `Saved ${written} of ${total}`;
        port.postMessage({ id: message.id, ok: true });
      } catch (caught) {
        port.postMessage({ id: message.id, ok: false, error: caught instanceof Error ? caught.message : 'The file could not be written.' });
      }
    })();
  });

  change.addEventListener('click', () => {
    void (async () => {
      error.textContent = '';
      try {
        const picker = (window as unknown as { showDirectoryPicker: DirectoryPicker }).showDirectoryPicker;
        folder = await picker({ mode: 'readwrite' });
        folderName.textContent = folder.name;
        change.textContent = 'Change';
        start.disabled = false;
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === 'AbortError') return;
        error.textContent = 'That folder cannot be used. Choose another folder.';
      }
    })();
  });
  start.addEventListener('click', () => {
    start.disabled = true;
    change.disabled = true;
    fill.disabled = true;
    progress.textContent = `Saved 0 of ${total}`;
    call({ type: 'zt:exportReady', requestId, fill: fill.checked }).catch((caught: unknown) => {
      error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Close this window.';
    });
  });
  cancel.addEventListener('click', () => {
    void call({ type: 'zt:cancelExport', requestId }).catch(() => undefined);
    window.close();
  });

  root.replaceChildren(
    h(
      'div',
      { class: 'screen allow', testid: 'zt-export-window' },
      h('div', { class: 'hd' }, h('div', { class: 'ttl' }, request.origin)),
      h(
        'div',
        { class: 'body' },
        h('p', { class: 'allow-lead' }, 'Export decrypted finance files to a folder'),
        h('div', { class: 'allow-op', testid: 'zt-export-label' }, svg('download', 18), h('span', {}, request.label)),
        h(
          'div',
          { class: 'allow-count' },
          h('span', {}, 'Files'),
          h('strong', { testid: 'zt-export-counts' }, `${plural(request.fileCount, 'file', 'files')} (${fileSizeLabel(request.fileBytes)}) and ${plural(request.csvCount, 'CSV file', 'CSV files')}`),
        ),
        h('div', { class: 'filebox' }, svg('folder', 18), folderName, change),
        h('label', { class: 'fin-check' }, fill, h('span', {}, 'Fill donor names into the CSV files')),
        h('div', { class: 'note' }, svg('info', 18), h('span', {}, 'The files are decrypted on this computer and saved in the folder. Nothing goes back to the platform.')),
        progress,
        error,
      ),
      h('div', { class: 'actions' }, cancel, start),
    ),
  );
}

async function render(): Promise<void> {
  const root = document.getElementById('app') as HTMLElement;
  const requestId = new URLSearchParams(location.search).get('requestId');
  if (!requestId) {
    renderError(root, 'This window was opened without a request. Close it.');
    return;
  }
  try {
    const { request } = await call<{ request: FinanceRequestView }>({ type: 'zt:getFinanceRequest', requestId });
    if (request.kind !== 'export') throw new Error('wrong window');
    renderChoose(root, requestId, request);
  } catch (error) {
    renderError(root, error instanceof RequestFailed ? error.message : 'This request is no longer open. Close this window.');
  }
}

void render();
