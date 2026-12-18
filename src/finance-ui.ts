/**
 * DOM pieces the finance windows and the popup share (RestoreMemberEngagement
 * #4407): saving decrypted bytes, reading a chosen file, the backup warning
 * (boards F2, F5) and the key file import form (board F6).
 */
import { BACKUP_REMINDER_DAYS, type FileKeyInfo } from './messages';
import { RequestFailed, call, formatDate, h, svg } from './ui';
import { fromBase64, toBase64, type Bytes } from './vault';

/** Saves bytes as a local file through a download link. No network: the URL is a `blob:` of this page. */
export function saveBytes(fileName: string, base64: string, type: string): void {
  const url = URL.createObjectURL(new Blob([fromBase64(base64)], { type: type || 'application/octet-stream' }));
  const link = h('a', { href: url, download: fileName, style: 'display:none' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function readFileBase64(file: File): Promise<string> {
  return toBase64(new Uint8Array(await file.arrayBuffer()) as Bytes);
}

export function fileSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** True when the popup shows the backup reminder (board Z7): no backup yet, or the last one is `BACKUP_REMINDER_DAYS` days old. */
export function backupIsDue(lastBackupAt: string | null, now: number): boolean {
  return lastBackupAt === null || now - Date.parse(lastBackupAt) >= BACKUP_REMINDER_DAYS * 24 * 60 * 60 * 1000;
}

/** Opens the popup page in a tab at `hash`: `#export` (Export backup) or `#import` (Import). */
export function openPopupTab(hash: '#export' | '#import'): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(`popup.html${hash}`) });
}

/** The warning box of boards F2 and F5. */
export function backupWarning(lastBackupAt: string | null, onBackup: () => void): HTMLElement {
  return h(
    'div',
    { class: 'note warn', testid: 'zt-finance-backup-warning' },
    svg('warning', 18),
    h(
      'div',
      { class: 'fin-warn' },
      h('b', {}, 'Make sure your Zero Trust recovery code and backup are safe'),
      h('span', { testid: 'zt-finance-last-backup' }, lastBackupAt ? `Last backed up ${formatDate(lastBackupAt)}.` : 'No backup yet.'),
      h('span', {}, 'Without them, nobody can open these files again.'),
      h('button', { class: 'link', type: 'button', testid: 'zt-finance-backup-now', onclick: onBackup }, 'Back up now'),
    ),
  );
}

/** One label and value line of a key screen. */
export function keyRow(label: string, value: string, testid?: string): HTMLElement {
  return h('div', { class: 'ro' }, h('span', {}, label), h('span', { class: 'mono', testid }, value));
}

/**
 * The key file import form: a `.ztkey` file and its code. `onImported`
 * runs with the key the worker added.
 */
export function keyFileImportForm(onImported: (key: FileKeyInfo) => void): HTMLElement {
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-keyfile-error', style: 'margin:0' });
  const input = h('input', { type: 'file', accept: '.ztkey,application/json', testid: 'zt-keyfile-file', class: 'hidden' });
  const chosen = h('span', { class: 'nm', testid: 'zt-keyfile-name' }, 'No file chosen');
  const code = h('input', { 'aria-label': 'Key file code', placeholder: 'Key file code', testid: 'zt-keyfile-code', autocomplete: 'off', spellcheck: 'false' });
  const submit = h('button', { class: 'btn pri', type: 'button', testid: 'zt-keyfile-import' }, 'Import key file');
  let text = '';
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (!file) return;
    chosen.textContent = file.name;
    void file.text().then((value) => {
      text = value;
    });
  });
  submit.addEventListener('click', () => {
    void (async () => {
      error.textContent = '';
      if (!text) {
        error.textContent = 'Choose the key file first.';
        return;
      }
      submit.disabled = true;
      try {
        const { key } = await call<{ key: FileKeyInfo }>({ type: 'importKeyFile', text, code: code.value });
        onImported(key);
      } catch (caught) {
        error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Try again.';
        submit.disabled = false;
      }
    })();
  });
  return h(
    'div',
    { class: 'fin-import', testid: 'zt-keyfile-form' },
    h('div', { class: 'filebox' }, svg('file', 18), chosen, h('button', { class: 'btn', type: 'button', style: 'margin-left:auto', onclick: () => input.click() }, 'Choose file'), input),
    h('div', { class: 'f' }, h('label', {}, 'Key file code'), code),
    error,
    submit,
  );
}
