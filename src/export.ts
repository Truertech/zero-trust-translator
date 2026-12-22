/**
 * The export window (boards F8 and F9, RestoreMemberEngagement #4407). The
 * admin picks a folder on this computer. The page then sends each finance
 * file and each CSV report, one at a time; the worker decrypts each file,
 * fills the donor names into each CSV when the box is ticked, and hands it
 * here through the export port, and this window writes it into the folder.
 */
import { fileSizeLabel, mintNote, okDisc, windowHeader, windowTitle } from './finance-ui';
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

/** Writes the file and answers its size in bytes. */
async function writeFile(folder: FileSystemDirectoryHandle, name: string, base64: string): Promise<number> {
  const handle = await folder.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  const bytes = fromBase64(base64);
  await writable.write(bytes);
  await writable.close();
  return bytes.length;
}

/** `1 file`, `1,280 files`. */
function counted(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count.toLocaleString('en-GB')} ${many}`;
}

/** Board F9. */
function renderDone(root: HTMLElement, folderName: string, message: Extract<ExportPortMessage, { kind: 'done' }>): void {
  root.replaceChildren(
    h(
      'div',
      { class: 'screen tint', testid: 'zt-export-done' },
      windowHeader(),
      h(
        'div',
        { class: 'wbody' },
        h(
          'div',
          { class: 'donec' },
          okDisc('lg'),
          h('div', { class: 'h' }, 'Export decrypted and saved'),
          h('div', { class: 'p', testid: 'zt-export-summary' }, `${counted(message.fileCount, 'file', 'files')} and ${counted(message.csvCount, 'CSV file', 'CSV files')} in ${folderName}`),
          message.filled && h('div', { class: 'p' }, 'Donor names filled in from your list'),
        ),
        message.failedCount > 0 &&
          h('div', { class: 'amber', role: 'alert', testid: 'zt-export-failed' }, h('span', {}, `${counted(message.failedCount, 'file', 'files')} could not be exported. Try the export again.`)),
      ),
      h('div', { class: 'actions' }, h('button', { class: 'btn pri', type: 'button', testid: 'zt-export-close', onclick: () => window.close() }, 'Done')),
    ),
  );
}

/** Board F8: choose the folder, then Export. While the files come in, only Cancel is left. */
function renderChoose(root: HTMLElement, requestId: string, request: ExportView): void {
  const port = chrome.runtime.connect({ name: `${EXPORT_PORT_PREFIX}${requestId}` });
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-export-error', style: 'margin:0' });
  const folderName = h('span', { class: 'nm', testid: 'zt-export-folder' }, 'No folder chosen');
  const fill = h('input', { type: 'checkbox', checked: true, testid: 'zt-export-fill' });
  const total = request.fileCount + request.csvCount;
  const progress = h('strong', { testid: 'zt-export-progress' }, `0 of ${total.toLocaleString('en-GB')}`);
  const bar = h('i', {});
  const sizes = h(
    'div',
    { class: 'sub', testid: 'zt-export-counts' },
    `${plural(request.fileCount, 'file', 'files')} (${fileSizeLabel(request.fileBytes)}) and ${plural(request.csvCount, 'CSV file', 'CSV files')}`,
  );
  const start = h('button', { class: 'btn pri', type: 'button', testid: 'zt-export-start', disabled: true }, 'Export');
  const cancel = h('button', { class: 'btn', type: 'button', testid: 'zt-export-cancel' }, 'Cancel');
  const change = h('button', { class: 'btn sm', type: 'button', testid: 'zt-export-choose' }, 'Choose folder');
  let folder: FileSystemDirectoryHandle | null = null;
  const used = new Set<string>();
  let written = 0;
  let writtenBytes = 0;

  const showProgress = (): void => {
    progress.textContent = `${written.toLocaleString('en-GB')} of ${total.toLocaleString('en-GB')}`;
    bar.style.width = `${total === 0 ? 100 : Math.min(100, Math.round((written / total) * 100))}%`;
    sizes.textContent = `${fileSizeLabel(Math.min(writtenBytes, request.fileBytes))} of ${fileSizeLabel(request.fileBytes)}`;
  };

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
        const name = await freeName(folder, message.name, used);
        writtenBytes += await writeFile(folder, name, message.data);
        written += 1;
        showProgress();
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
    start.classList.add('hidden');
    change.disabled = true;
    fill.disabled = true;
    showProgress();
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
      { class: 'screen tint', testid: 'zt-export-window' },
      windowHeader(),
      h(
        'div',
        { class: 'wbody' },
        windowTitle('Export to a folder', request.origin, request.label, 'zt-export-label'),
        h('div', { class: 'pickbox' }, svg('folder', 20, 2, '#454B54'), folderName, change),
        h(
          'div',
          { class: 'prog' },
          h('div', { class: 'top' }, h('span', {}, 'Decrypting files'), progress),
          h('div', { class: 'track', 'aria-hidden': 'true' }, bar),
          sizes,
        ),
        h('label', { class: 'wcheck' }, fill, h('span', {}, 'Fill donor names into the CSV files')),
        error,
        mintNote('Keep the platform page open until the export finishes'),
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
