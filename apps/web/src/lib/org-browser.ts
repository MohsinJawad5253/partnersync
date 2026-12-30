// The browser's side of the organisation store (P1-12 part 2): localStorage for the selected organisation id, and a
// channel to the other tabs (BroadcastChannel, or the `storage` event when BroadcastChannel does not exist).
//
// THE ONLY STORAGE IN THIS APP. What goes in: the id of the selected organisation (a UUID, not a secret) and, on the
// fallback path, a short "organisation selected" or "signed out" message with a counter. Never data, a name, a link or a
// token (org-store.ts hands this file nothing else, and org-store.test.ts checks what is written).
//
// Everything is guarded: reading `localStorage` can throw (blocked cookies, a sandboxed frame, private modes), and a
// storage that is full or blocked must not break the page. A tab with no storage still works; it just cannot tell the
// other tabs by storage, and a reload forgets the selection.
//
// Sources (read 2026-12-30): BroadcastChannel https://developer.mozilla.org/docs/Web/API/BroadcastChannel (the sender
// does not receive its own message; same origin and same browser profile only); the `storage` event
// https://developer.mozilla.org/docs/Web/API/Window/storage_event (fires in the OTHER documents of the origin, and only
// when the value really changes, hence the counter).
import {
  parseCrossTabMessage,
  parseOrgId,
  type CrossTabChannel,
  type CrossTabMessage,
  type OrgStorage,
} from "./org-store";

export const SELECTED_ORG_KEY = "partnersync.selected-org";
export const MESSAGE_KEY = "partnersync.tab-message";
export const CHANNEL_NAME = "partnersync";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  close(): void;
}

/** The parts of `window` this file uses, so a test can pass a fake. */
export interface BrowserHost {
  readonly localStorage?: StorageLike;
  readonly BroadcastChannel?: new (name: string) => ChannelLike;
  addEventListener(type: string, listener: (event: never) => void): void;
  removeEventListener(type: string, listener: (event: never) => void): void;
  readonly document?: {
    readonly visibilityState?: string;
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  };
}

/** `window.localStorage`, or null when the browser refuses (the property access itself can throw). */
function localStorageOf(host: BrowserHost | undefined): StorageLike | null {
  try {
    return host?.localStorage ?? null;
  } catch {
    return null;
  }
}

export function createBrowserStorage(host: BrowserHost | undefined): OrgStorage {
  const store = localStorageOf(host);
  let persistent = store !== null;
  if (store !== null) {
    // A probe: some browsers hand out a storage object that throws on every write.
    try {
      store.setItem(`${SELECTED_ORG_KEY}.probe`, "1");
      store.removeItem(`${SELECTED_ORG_KEY}.probe`);
    } catch {
      persistent = false;
    }
  }
  return {
    persistent,
    read() {
      if (store === null) return null;
      try {
        return store.getItem(SELECTED_ORG_KEY);
      } catch {
        return null;
      }
    },
    write(orgId) {
      if (store === null) return;
      try {
        if (orgId === null) store.removeItem(SELECTED_ORG_KEY);
        else if (parseOrgId(orgId) !== null) store.setItem(SELECTED_ORG_KEY, orgId);
      } catch {
        // Full or blocked: the selection lives in memory for this tab.
      }
    },
  };
}

const NO_CHANNEL: CrossTabChannel = {
  post() {
    /* nothing to tell */
  },
  subscribe() {
    return () => undefined;
  },
};

export function createBrowserChannel(host: BrowserHost | undefined): CrossTabChannel {
  if (host === undefined) return NO_CHANNEL;

  if (typeof host.BroadcastChannel === "function") {
    try {
      const channel = new host.BroadcastChannel(CHANNEL_NAME);
      const handlers = new Set<(message: CrossTabMessage) => void>();
      const onMessage = (event: { data: unknown }) => {
        const message = parseCrossTabMessage(event.data);
        if (message !== null) for (const handler of [...handlers]) handler(message);
      };
      channel.addEventListener("message", onMessage);
      return {
        post(message) {
          try {
            channel.postMessage(message);
          } catch {
            // A closed channel: nothing to do.
          }
        },
        subscribe(handler) {
          handlers.add(handler);
          return () => {
            handlers.delete(handler);
          };
        },
      };
    } catch {
      // Fall through to the storage event.
    }
  }

  const store = localStorageOf(host);
  if (store === null) return NO_CHANNEL;
  let counter = 0;
  return {
    post(message) {
      counter += 1;
      try {
        // The counter makes the value differ each time, so the other tabs always get an event.
        store.setItem(MESSAGE_KEY, JSON.stringify({ ...message, n: `${Date.now()}-${counter}` }));
        store.removeItem(MESSAGE_KEY);
      } catch {
        // Blocked or full: the other tabs are not told.
      }
    },
    subscribe(handler) {
      const listener = (event: { key: string | null; newValue: string | null }) => {
        if (event.key !== MESSAGE_KEY || event.newValue === null) return;
        let raw: unknown;
        try {
          raw = JSON.parse(event.newValue);
        } catch {
          return;
        }
        const message = parseCrossTabMessage(raw);
        if (message !== null) handler(message);
      };
      host.addEventListener("storage", listener as (event: never) => void);
      return () => host.removeEventListener("storage", listener as (event: never) => void);
    },
  };
}

/** Calls the handler when the tab becomes visible or the window gets focus: a tab that slept may have missed a message. */
export function createVisibilityListener(host: BrowserHost | undefined) {
  return (handler: () => void): (() => void) => {
    if (host === undefined) return () => undefined;
    const onFocus = () => handler();
    const onVisibility = () => {
      if (host.document?.visibilityState === "visible") handler();
    };
    host.addEventListener("focus", onFocus);
    host.document?.addEventListener("visibilitychange", onVisibility);
    return () => {
      host.removeEventListener("focus", onFocus);
      host.document?.removeEventListener("visibilitychange", onVisibility);
    };
  };
}
