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
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** The host of the page that asked, such as `rb-branch.org.uk`. The window shows it as a security cue. */
export function originHost(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/** The white header of a Translator window: the teal shield and the title. `extra` goes on the right. */
export function windowHeader(title = 'Zero Trust Translator', ...extra: (Node | false)[]): HTMLElement {
  return h('div', { class: 'hd' }, h('div', { class: 'logo' }, svg('shieldCheck', 16, 2.2)), h('div', { class: 'ttl' }, title), ...extra);
}

/** The title of a Translator window, with the line "<site host> · <action>" under it. */
export function windowTitle(title: string, origin: string, action: string, actionTestid?: string): HTMLElement {
  return h(
    'div',
    { class: 'wtitle' },
    h('div', { class: 'h' }, title),
    h('div', { class: 's' }, h('span', { testid: 'zt-window-origin' }, originHost(origin)), action !== '' && ' · ', action !== '' && h('span', { testid: actionTestid }, action)),
  );
}

/** The mint note at the foot of a window body. */
export function mintNote(text: string, testid?: string): HTMLElement {
  return h('div', { class: 'mint', testid }, text);
}

/** A white card with one label and value per line. */
export function infoCard(...rows: HTMLElement[]): HTMLElement {
  return h('div', { class: 'card' }, ...rows);
}

export function cardRow(label: string, value: Node | string, testid?: string, valueClass = ''): HTMLElement {
  return h('div', { class: 'r' }, h('span', {}, label), h('strong', { class: valueClass || false, testid }, value));
}

/** The large dark green disc with a white tick. */
export function okDisc(size: 'sm' | 'lg' = 'lg'): HTMLElement {
  return h('div', { class: `okdisc ${size}`, 'aria-hidden': 'true' }, svg('check', size === 'lg' ? 28 : 24, 3));
}

/** True when the popup shows the backup reminder (board Z7): no backup yet, or the last one is `BACKUP_REMINDER_DAYS` days old. */
export function backupIsDue(lastBackupAt: string | null, now: number): boolean {
  return lastBackupAt === null || now - Date.parse(lastBackupAt) >= BACKUP_REMINDER_DAYS * 24 * 60 * 60 * 1000;
}

/** Opens the popup page in a tab at `hash`: `#export` (Export backup) or `#import` (Import). */
export function openPopupTab(hash: '#export' | '#import'): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(`popup.html${hash}`) });
}

/** The amber warning box of boards F2 and F5. */
export function backupWarning(lastBackupAt: string | null, onBackup: () => void): HTMLElement {
  return h(
    'div',
    { class: 'amber', role: 'alert', testid: 'zt-finance-backup-warning' },
    h('strong', {}, 'Make sure your Zero Trust recovery code and backup are safe'),
    h(
      'span',
      {},
      h('span', { testid: 'zt-finance-last-backup' }, lastBackupAt ? `Last backed up ${formatDate(lastBackupAt)}.` : 'No backup yet.'),
      ' Without them, nobody can open these files again.',
    ),
    h('button', { class: 'link amber-link', type: 'button', testid: 'zt-finance-backup-now', onclick: onBackup }, 'Back up now'),
  );
}

/** One label and value line of a key screen: grey label left, bold monospace value right. */
export function keyRow(label: string, value: string, testid?: string): HTMLElement {
  return h('div', { class: 'kv' }, h('span', {}, label), h('span', { class: 'v mono', testid }, value));
}

/**
 * The key file import form: a `.ztkey` file and its code. `onImported`
 * runs with the key the worker added. The form shows only one button,
 * "Import key file", until the admin clicks it (board F6).
 */
export function keyFileImportForm(onImported: (key: FileKeyInfo) => void): HTMLElement {
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-keyfile-error', style: 'margin:0' });
  const input = h('input', { type: 'file', accept: '.ztkey,application/json', testid: 'zt-keyfile-file', class: 'hidden' });
  const chosen = h('span', { class: 'nm', testid: 'zt-keyfile-name' }, 'No file chosen');
  const code = h('input', { 'aria-label': 'Key file code', placeholder: 'Key file code', testid: 'zt-keyfile-code', autocomplete: 'off', spellcheck: 'false' });
  const submit = h('button', { class: 'btn pri wide', type: 'button', testid: 'zt-keyfile-import' }, 'Import key file');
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
  const form = h(
    'div',
    { class: 'fin-import hidden', testid: 'zt-keyfile-form' },
    h('div', { class: 'pickbox' }, svg('file', 20, 2, '#454B54'), chosen, h('button', { class: 'btn sm', type: 'button', onclick: () => input.click() }, 'Choose file'), input),
    h('div', { class: 'f' }, h('label', {}, 'Key file code'), code),
    error,
    submit,
  );
  const open = h('button', { class: 'btn pri wide', type: 'button', testid: 'zt-keyfile-open' }, 'Import key file');
  open.addEventListener('click', () => {
    open.classList.add('hidden');
    form.classList.remove('hidden');
    code.focus();
  });
  return h('div', { class: 'fin-import' }, open, form);
}
