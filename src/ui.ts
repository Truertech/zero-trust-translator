/**
 * Small DOM helpers shared by the popup, the options page and the unlock
 * window. Every text goes in with `textContent`; only the static icon
 * markup of `icons.ts` goes in as HTML.
 */
import { icon, type IconName } from './icons';
import {
  CEREMONY_PORT,
  CHECK_WINDOW_MS,
  send,
  type CeremonyOp,
  type MethodView,
  type Response,
  type ScreenHash,
  type ScreenPage,
  type SecretMessage,
  type StateView,
} from './messages';
import type { PasskeyKind } from './vault';
import { NO_PRF_MESSAGE, NoPrfError, assertPasskey, registerPasskey, type RegisteredPasskey } from './webauthn';

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;

/** Makes an element. `on<event>` attributes become listeners; `false`, `null` and `undefined` values are left out. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) {
      continue;
    }
    if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'class') {
      el.className = String(value);
    } else if (key === 'testid') {
      el.setAttribute('data-testid', String(value));
    } else if (key === 'value' && 'value' in el) {
      (el as HTMLInputElement).value = String(value);
    } else if (key === 'checked' || key === 'disabled') {
      (el as HTMLInputElement)[key] = value === true;
    } else {
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  append(el, children);
  return el;
}

function append(el: Element, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    el.append(child);
  }
}

/** A `<span>` that holds one icon. */
export function svg(name: IconName, size = 16, strokeWidth = 2, stroke?: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'i';
  span.innerHTML = icon(name, size, strokeWidth, stroke);
  return span;
}

/**
 * A link of the page's hidden `#links` block. The addresses live in the HTML
 * only: `scripts/check-no-network.mjs` refuses a remote URL in a bundle.
 */
export function pageLink(name: 'source' | 'release'): string {
  return document.querySelector(`#links [data-link="${name}"]`)?.getAttribute('href') ?? '#';
}

const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** "6 Nov 2026". */
export function formatDate(iso: string): string {
  return DATE.format(new Date(iso));
}

/** "today", "yesterday" or "6 Nov 2026", for when a key was last used. */
export function formatDay(iso: string, now: number): string {
  const day = (t: number): string => new Date(t).toDateString();
  if (day(Date.parse(iso)) === day(now)) {
    return 'today';
  }
  if (day(Date.parse(iso)) === day(now - 86_400_000)) {
    return 'yesterday';
  }
  return formatDate(iso);
}

/** "just now", "1 minute ago", "22 minutes ago". */
export function minutesAgo(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) {
    return 'just now';
  }
  return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
}

export function autoLockLabel(minutes: number): string {
  if (minutes >= 60) {
    return minutes === 60 ? '1 hour' : `${minutes / 60} hours`;
  }
  return `${minutes} min`;
}

/** `1 file`, `3 files`. */
export function plural(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

export function peopleLabel(count: number): string {
  return count === 1 ? '1 person' : `${count} people`;
}

/** Whether a guarded action can run now without a new check. */
export function checkIsRecent(state: StateView): boolean {
  return state.lastCheckAt !== null && state.now - state.lastCheckAt <= CHECK_WINDOW_MS;
}

export function passkeys(state: StateView, kind?: PasskeyKind): MethodView[] {
  return state.methods.filter((m) => m.type === 'passkey' && (kind === undefined || m.kind === kind));
}

export function hasPassword(state: StateView): boolean {
  return state.methods.some((m) => m.type === 'password');
}

/** The texts of the Export backup screen for the unlock methods that are set up. */
export interface BackupTexts {
  /** The line under "Encrypted backup". */
  opensWith: string;
  /** The green note. */
  note: string;
  /** True when only the recovery code opens the backup: no password and no security key. */
  recoveryOnly: boolean;
}

/**
 * A backup holds a key for the password, each security key and the recovery
 * code, never for Windows Hello (`makeBackup` in `vault.ts`), so these texts
 * name only those.
 */
export function backupTexts(state: StateView): BackupTexts {
  const password = hasPassword(state);
  const key = passkeys(state, 'cross-platform').length > 0;
  const hello = passkeys(state, 'platform').length > 0;
  const opener = password && key ? 'password, security key or' : password ? 'password or' : key ? 'security key or' : null;
  return {
    opensWith: opener === null ? 'Opens with your recovery code only, on any PC' : `Opens with your ${opener} recovery code, on any PC`,
    note: hello ? 'Encrypted on this computer before it is saved. Windows Hello cannot open it on another PC.' : 'Encrypted on this computer before it is saved.',
    recoveryOnly: opener === null,
  };
}

/** The unlock methods that are set up, as one string, to see whether they changed. */
export function methodsKey(state: StateView): string {
  return state.methods
    .map((m) => m.id)
    .sort()
    .join(',');
}

/**
 * Whether the open Export backup screen must be drawn again after a re-read of the state.
 * It is drawn again only when the unlock methods changed, so a tick in the
 * "I have my recovery code" box stays when nothing changed. `drawnWith` is null
 * when another screen shows, and `next` is undefined when a newer re-read replaced this one.
 */
export function exportRedrawNeeded(drawnWith: string | null, next: StateView | undefined): next is StateView {
  return next !== undefined && drawnWith !== null && methodsKey(next) !== drawnWith;
}

/**
 * Keeps only the result of the most recently started call of `fn`: when a second call
 * starts before an earlier one's result arrives, the earlier result resolves to
 * `undefined` instead, whichever call finishes first. Guards a re-read triggered by a
 * storage change against two changes in close succession resolving out of order, which
 * would otherwise let the older read overwrite state the newer read already set.
 */
export function latestOnly<T>(): (fn: () => Promise<T>) => Promise<T | undefined> {
  let latest = 0;
  return async (fn) => {
    const mine = ++latest;
    const result = await fn();
    return mine === latest ? result : undefined;
  };
}

/**
 * Runs a Windows Hello or security key dialog with the ceremony port open.
 * If this page closes while the dialog runs (a popup loses focus), the
 * service worker opens the same request in `unlock.html`.
 */
export async function withCeremony<T>(op: CeremonyOp, kind: PasskeyKind, run: () => Promise<T>): Promise<T> {
  const port = chrome.runtime.connect({ name: CEREMONY_PORT });
  port.postMessage({ op, kind });
  try {
    return await run();
  } finally {
    port.postMessage({ done: true });
    port.disconnect();
  }
}

/**
 * Chrome allows only one `navigator.credentials` dialog per page, but a
 * second click on an unlock, check or setup button (no dialog yet showing)
 * would still start a second one, and Chrome then cancels the FIRST dialog
 * with a confusing error. This keeps every passkey call in this extension
 * to one at a time, so a second click fails fast with a clear message
 * instead of cancelling the one already running.
 */
let ceremonyBusy = false;

export class CeremonyBusyError extends Error {
  constructor() {
    super('A Windows Hello or security key check is already running. Finish it, then try again.');
    this.name = 'CeremonyBusyError';
  }
}

async function exclusiveCeremony<T>(run: () => Promise<T>): Promise<T> {
  if (ceremonyBusy) {
    throw new CeremonyBusyError();
  }
  ceremonyBusy = true;
  try {
    return await run();
  } finally {
    ceremonyBusy = false;
  }
}

/** Asks one of the passkeys of `kind` and returns the secret for the service worker. */
export async function passkeySecret(state: StateView, kind: PasskeyKind): Promise<SecretMessage> {
  return exclusiveCeremony(async () => {
    const asserted = await assertPasskey(passkeys(state, kind).map((m) => ({ credentialId: m.credentialId ?? '', prfSalt: m.prfSalt ?? '' })));
    return { type: 'passkey', credentialId: asserted.credentialId, prfOutput: asserted.prfOutput };
  });
}

/** Makes a new passkey, with a name for the Security page. */
export async function newPasskey(kind: PasskeyKind, name: string): Promise<RegisteredPasskey & { name: string }> {
  return exclusiveCeremony(async () => ({ ...(await registerPasskey(kind)), name }));
}

/** The text to show for a failed WebAuthn dialog. The admin closing the dialog shows nothing. */
export function ceremonyError(error: unknown): string | null {
  if (error instanceof NoPrfError) {
    return NO_PRF_MESSAGE;
  }
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) {
    return 'The check was cancelled or timed out. Try again.';
  }
  if (error instanceof DOMException && error.name === 'InvalidStateError') {
    return 'This key is already set up.';
  }
  return error instanceof Error ? error.message : String(error);
}

/** Sends a request and throws its message when it fails. */
export async function call<T = object>(request: Parameters<typeof send>[0]): Promise<T> {
  const response = (await send<T>(request)) as Response<T>;
  if (!response.ok) {
    throw new RequestFailed(response.error, response.message);
  }
  return response;
}

export class RequestFailed extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RequestFailed';
  }
}

export async function getState(): Promise<StateView> {
  return (await call<{ state: StateView }>({ type: 'getState' })).state;
}

/**
 * Opens a Translator screen in its one Translator window, never in a
 * browser tab (RestoreMemberEngagement #4478). The service worker finds the
 * window, so a second click brings the same window to the front.
 */
export function openScreen(page: ScreenPage, hash?: ScreenHash): void {
  void send({ type: 'openScreen', page, hash });
}

/**
 * Makes the inside of a Translator window `width` by `height` pixels, the
 * size the page is drawn for, so no scroll bar shows. Chrome counts the
 * window frame in the size it opens a window at. It does nothing in the
 * toolbar popup or in a browser tab.
 */
export async function fitTranslatorWindow(width: number, height: number): Promise<void> {
  try {
    const win = await chrome.windows.getCurrent();
    const dw = width - window.innerWidth;
    const dh = height - window.innerHeight;
    if (win.type !== 'popup' || win.id === undefined || (dw === 0 && dh === 0)) return;
    await chrome.windows.update(win.id, { width: (win.width ?? width) + dw, height: (win.height ?? height) + dh });
  } catch {
    // The window keeps the size it opened at.
  }
}

/** Saves text as a local file through a download link. No network: the URL is a `blob:` of this page. */
export function saveFile(fileName: string, text: string, type = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = h('a', { href: url, download: fileName, style: 'display:none' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
