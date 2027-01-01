/**
 * An in-memory stand-in for the part of the `chrome` API that the service
 * worker (`src/background.ts`) uses, for the unit tests only. It records
 * every call the tests assert on: the session access level, the idle
 * detection interval, the refresh messages sent to tabs and the windows
 * opened.
 *
 * `get` and `set` copy every value, as the real API does (it serialises
 * every value), so a test never shares an object with the worker.
 */
import type { ChromeApi, MessageSender } from '../../src/background';

export const EXTENSION_ID = 'ztfakeextensionid';
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}/`;

/** A sender that is an extension page (the popup). */
export const PAGE_SENDER: MessageSender = { id: EXTENSION_ID, url: `${EXTENSION_ORIGIN}popup.html` };

/** A sender that is the content script in a branch platform tab. */
export const CONTENT_SENDER: MessageSender = { id: EXTENSION_ID, url: 'https://app.example.org/members', tab: { id: 1 } };

/** The tab whose `sendMessage` rejects, as Chrome does for a tab with no content script. */
export const TAB_WITHOUT_CONTENT_SCRIPT = 2;

export class FakeStorageArea {
  data: Record<string, unknown> = {};

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    if (keys === null) {
      return structuredClone(this.data);
    }
    const out: Record<string, unknown> = {};
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      if (key in this.data) {
        out[key] = structuredClone(this.data[key]);
      }
    }
    return out;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    this.data = { ...this.data, ...structuredClone(items) };
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      delete this.data[key];
    }
  }

  async clear(): Promise<void> {
    this.data = {};
  }
}

export class FakeSessionArea extends FakeStorageArea {
  accessLevels: string[] = [];

  async setAccessLevel(options: { accessLevel: string }): Promise<void> {
    this.accessLevels.push(options.accessLevel);
  }
}

type MessageListener = (message: unknown, sender: MessageSender, sendResponse: (r: unknown) => void) => boolean | void;

export interface FakePort {
  name: string;
  onMessage: { addListener(fn: (message: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
  /** Sends a message from the page to the worker. */
  post(message: unknown): void;
  /** Closes the port from the page side. */
  disconnect(): void;
}

export function makePort(name: string): FakePort {
  const messageListeners: ((message: unknown) => void)[] = [];
  const disconnectListeners: (() => void)[] = [];
  return {
    name,
    onMessage: { addListener: (fn) => void messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => void disconnectListeners.push(fn) },
    post: (message) => messageListeners.forEach((fn) => fn(message)),
    disconnect: () => disconnectListeners.forEach((fn) => fn()),
  };
}

export class FakeChrome {
  readonly local = new FakeStorageArea();
  readonly session = new FakeSessionArea();
  readonly idleIntervals: number[] = [];
  /** Every `tabs.sendMessage` call, including the one that rejects. */
  readonly sent: { tabId: number; message: unknown }[] = [];
  /**
   * The open extension pages, as `runtime.getContexts` lists them. Each
   * `windows.create` adds one, in a `popup` window.
   */
  contexts: { tabId: number; windowId: number; documentUrl: string }[] = [];
  /** The type of each window by id: `popup` is a Translator window, `normal` a browser window. */
  readonly windowTypes = new Map<number, string>();
  /** Every `tabs.update` call (a Translator window pointed at another screen). */
  readonly tabsUpdated: { tabId: number; url: string }[] = [];
  /** Every `tabs.reload` call. */
  readonly tabsReloaded: number[] = [];
  /** Tab 3 has no id, as a devtools window can have. */
  tabs: { id?: number }[] = [{ id: 1 }, { id: TAB_WITHOUT_CONTENT_SCRIPT }, {}];
  messageListeners: MessageListener[] = [];
  connectListeners: ((port: FakePort) => void)[] = [];
  idleListeners: ((state: string) => void)[] = [];
  /** Every `windows.create` call: the Allow, finance and Translator windows. */
  readonly windowsCreated: { url: string; width: number; height: number }[] = [];
  /** How many times the toolbar popup was opened. */
  popupsOpened = 0;
  /** Set true to make `action.openPopup` throw, as Chrome does with no focused window. */
  popupFails = false;
  readonly windowsRemoved: number[] = [];
  /** Every `windows.update` call (a window brought to the front). */
  readonly windowsUpdated: { windowId: number; updateInfo: object }[] = [];
  /** Set to make `windows.create` wait until the test calls the function it holds. */
  holdCreate = false;
  /** The `windows.create` calls the test holds, in order: each one gives its window id when called. */
  readonly heldCreates: (() => void)[] = [];
  windowRemovedListeners: ((windowId: number) => void)[] = [];
  private nextWindowId = 1;
  /** What `runtime.requestUpdateCheck` answers; an Error makes it reject. */
  updateCheck: { status: string; version?: string } | Error = { status: 'no_update' };
  /** How many times `runtime.reload` ran. */
  reloads = 0;
  updateAvailableListeners: ((details: { version: string }) => void)[] = [];
  installedListeners: ((details: { reason: string }) => void)[] = [];
  /** Every `tabs.query` query. */
  readonly queries: object[] = [];
  /** Every `scripting.executeScript` call, including the one that rejects. */
  readonly injected: { tabId: number; files: string[] }[] = [];

  /** Simulates the admin closing an Allow window, as Chrome fires `onRemoved` for any reason. */
  fireWindowRemoved(windowId: number): void {
    this.windowRemovedListeners.forEach((fn) => fn(windowId));
  }

  readonly api: ChromeApi = {
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `${EXTENSION_ORIGIN}${path}`,
      getManifest: () => ({ version: '1.0.0', content_scripts: [{ matches: ['https://app.example.org/*'], js: ['content.js'] }] }),
      onMessage: { addListener: (fn) => void this.messageListeners.push(fn) },
      onConnect: { addListener: (fn) => void this.connectListeners.push(fn as (port: FakePort) => void) },
      getContexts: async () => structuredClone(this.contexts),
      requestUpdateCheck: async () => {
        if (this.updateCheck instanceof Error) {
          throw this.updateCheck;
        }
        return { ...this.updateCheck };
      },
      reload: () => {
        this.reloads += 1;
      },
      onUpdateAvailable: { addListener: (fn) => void this.updateAvailableListeners.push(fn) },
      onInstalled: { addListener: (fn) => void this.installedListeners.push(fn) },
    },
    scripting: {
      executeScript: async (injection: { target: { tabId: number }; files: string[] }) => {
        this.injected.push({ tabId: injection.target.tabId, files: injection.files });
        if (injection.target.tabId === TAB_WITHOUT_CONTENT_SCRIPT) {
          throw new Error('Cannot access contents of the page.');
        }
        return [];
      },
    },
    storage: { local: this.local, session: this.session },
    idle: {
      setDetectionInterval: (seconds: number) => void this.idleIntervals.push(seconds),
      onStateChanged: { addListener: (fn) => void this.idleListeners.push(fn) },
    },
    tabs: {
      query: async (query: object) => {
        this.queries.push(query);
        return structuredClone(this.tabs);
      },
      sendMessage: async (tabId: number, message: unknown) => {
        this.sent.push({ tabId, message });
        if (tabId === TAB_WITHOUT_CONTENT_SCRIPT) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return undefined;
      },
      update: async (tabId: number, properties: { url: string }) => {
        this.tabsUpdated.push({ tabId, url: properties.url });
        const context = this.contexts.find((c) => c.tabId === tabId);
        if (context) context.documentUrl = properties.url;
        return {};
      },
      reload: async (tabId: number) => {
        this.tabsReloaded.push(tabId);
      },
    },
    action: {
      openPopup: async () => {
        if (this.popupFails) {
          throw new Error('Could not find an active browser window.');
        }
        this.popupsOpened += 1;
      },
    },
    windows: {
      create: async (createData: { url: string; type: 'popup'; width: number; height: number }) => {
        this.windowsCreated.push(createData);
        const id = this.nextWindowId++;
        this.windowTypes.set(id, createData.type);
        this.contexts.push({ tabId: 100 + id, windowId: id, documentUrl: createData.url });
        if (this.holdCreate) await new Promise<void>((resolve) => this.heldCreates.push(resolve));
        return { id };
      },
      remove: async (windowId: number) => {
        this.windowsRemoved.push(windowId);
        this.contexts = this.contexts.filter((c) => c.windowId !== windowId);
      },
      update: async (windowId: number, updateInfo: object) => {
        this.windowsUpdated.push({ windowId, updateInfo });
        return {};
      },
      get: async (windowId: number) => {
        const type = this.windowTypes.get(windowId);
        if (type === undefined) throw new Error(`No window with id: ${windowId}.`);
        return { type };
      },
      onRemoved: { addListener: (fn) => void this.windowRemovedListeners.push(fn) },
    },
  };

  /** A copy of both storage areas, to start another fake from the same state. */
  snapshot(): StorageSnapshot {
    return { local: structuredClone(this.local.data), session: structuredClone(this.session.data) };
  }

  static from(snapshot: StorageSnapshot): FakeChrome {
    const chrome = new FakeChrome();
    chrome.local.data = structuredClone(snapshot.local);
    chrome.session.data = structuredClone(snapshot.session);
    return chrome;
  }
}

export interface StorageSnapshot {
  local: Record<string, unknown>;
  session: Record<string, unknown>;
}
