// The browser adapters of the organisation store (P1-12 part 2): localStorage, BroadcastChannel, the `storage` event
// fallback, and a browser where storage throws. Fake `window` objects; no browser.
import { describe, expect, it, vi } from "vitest";
import {
  CHANNEL_NAME,
  MESSAGE_KEY,
  SELECTED_ORG_KEY,
  createBrowserChannel,
  createBrowserStorage,
  createVisibilityListener,
  type BrowserHost,
} from "./org-browser";
import type { CrossTabMessage } from "./org-store";

const A = "0b9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f60";

class FakeStorage {
  readonly items = new Map<string, string>();
  readonly log: { op: string; key: string; value?: string }[] = [];
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.log.push({ op: "set", key, value });
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.log.push({ op: "remove", key });
    this.items.delete(key);
  }
}

/** A window whose localStorage throws on every access (blocked cookies, sandboxed frame). */
function throwingHost(): BrowserHost {
  return Object.defineProperty(
    { addEventListener: () => undefined, removeEventListener: () => undefined },
    "localStorage",
    {
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    },
  ) as BrowserHost;
}

describe("createBrowserStorage", () => {
  it("reads and writes only the selected organisation id", () => {
    const local = new FakeStorage();
    const storage = createBrowserStorage({
      localStorage: local,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    expect(storage.persistent).toBe(true);
    expect(storage.read()).toBeNull();
    storage.write(A);
    expect(local.items.get(SELECTED_ORG_KEY)).toBe(A);
    expect(storage.read()).toBe(A);
    storage.write(null);
    expect(local.items.has(SELECTED_ORG_KEY)).toBe(false);
    // Anything that is not an organisation id is never written.
    storage.write("some name or token");
    expect(local.items.has(SELECTED_ORG_KEY)).toBe(false);
    // The probe leaves nothing behind.
    expect([...local.items.keys()]).toEqual([]);
  });

  it("works without localStorage: reads null, writes nothing, says it is not persistent", () => {
    for (const host of [undefined, throwingHost()]) {
      const storage = createBrowserStorage(host);
      expect(storage.persistent).toBe(false);
      expect(storage.read()).toBeNull();
      expect(() => storage.write(A)).not.toThrow();
    }
  });

  it("survives a storage that throws on every call (a full or blocked store)", () => {
    const broken = {
      getItem: () => {
        throw new Error("x");
      },
      setItem: () => {
        throw new Error("x");
      },
      removeItem: () => {
        throw new Error("x");
      },
    };
    const storage = createBrowserStorage({
      localStorage: broken,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    expect(storage.persistent).toBe(false);
    expect(storage.read()).toBeNull();
    expect(() => storage.write(A)).not.toThrow();
    expect(() => storage.write(null)).not.toThrow();
  });
});

describe("createBrowserChannel with BroadcastChannel", () => {
  class FakeChannel {
    static all: FakeChannel[] = [];
    readonly listeners = new Set<(event: { data: unknown }) => void>();
    readonly sent: unknown[] = [];
    constructor(readonly name: string) {
      FakeChannel.all.push(this);
    }
    postMessage(message: unknown) {
      this.sent.push(message);
    }
    addEventListener(_type: "message", listener: (event: { data: unknown }) => void) {
      this.listeners.add(listener);
    }
    removeEventListener(_type: "message", listener: (event: { data: unknown }) => void) {
      this.listeners.delete(listener);
    }
    close() {
      /* nothing */
    }
    receive(data: unknown) {
      for (const listener of [...this.listeners]) listener({ data });
    }
  }

  const host = (): BrowserHost => ({
    BroadcastChannel: FakeChannel,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });

  it("posts on the named channel, and hands only valid messages to subscribers", () => {
    FakeChannel.all = [];
    const channel = createBrowserChannel(host());
    const received: CrossTabMessage[] = [];
    const stop = channel.subscribe((m) => received.push(m));
    const raw = FakeChannel.all[0] as FakeChannel;
    expect(raw.name).toBe(CHANNEL_NAME);

    channel.post({ type: "org-selected", orgId: A });
    expect(raw.sent).toEqual([{ type: "org-selected", orgId: A }]);

    raw.receive({ type: "org-selected", orgId: A });
    raw.receive({ type: "org-selected", orgId: "<script>" });
    raw.receive("junk");
    raw.receive({ type: "signed-out" });
    expect(received).toEqual([{ type: "org-selected", orgId: A }, { type: "signed-out" }]);

    stop();
    raw.receive({ type: "signed-out" });
    expect(received).toHaveLength(2);
  });

  it("a channel that throws when it is used does not break the page", () => {
    class Throwing extends FakeChannel {
      override postMessage(): void {
        throw new Error("closed");
      }
    }
    const channel = createBrowserChannel({ ...host(), BroadcastChannel: Throwing });
    expect(() => channel.post({ type: "signed-out" })).not.toThrow();
  });
});

describe("createBrowserChannel without BroadcastChannel (the storage event)", () => {
  function setup() {
    const local = new FakeStorage();
    const listeners = new Set<(event: { key: string | null; newValue: string | null }) => void>();
    const hostObject: BrowserHost = {
      localStorage: local,
      addEventListener: (type, listener) => {
        if (type === "storage") listeners.add(listener as never);
      },
      removeEventListener: (type, listener) => {
        if (type === "storage") listeners.delete(listener as never);
      },
    };
    const fire = (key: string | null, newValue: string | null) => {
      for (const listener of [...listeners]) listener({ key, newValue });
    };
    return { local, hostObject, fire, listeners };
  }

  it("writes a short message with a counter, and removes it again", () => {
    const { local, hostObject } = setup();
    const channel = createBrowserChannel(hostObject);
    channel.post({ type: "org-selected", orgId: A });
    channel.post({ type: "org-selected", orgId: A });
    const sets = local.log.filter((l) => l.op === "set" && l.key === MESSAGE_KEY);
    expect(sets).toHaveLength(2);
    // The counter makes each value differ, so the other tabs always get an event.
    expect(sets[0]?.value).not.toBe(sets[1]?.value);
    const parsed = JSON.parse(sets[0]?.value ?? "{}") as Record<string, unknown>;
    expect(parsed["type"]).toBe("org-selected");
    expect(parsed["orgId"]).toBe(A);
    expect(Object.keys(parsed).sort()).toEqual(["n", "orgId", "type"]);
    expect(local.items.has(MESSAGE_KEY)).toBe(false);
  });

  it("delivers valid messages from the storage event and ignores everything else", () => {
    const { hostObject, fire, listeners } = setup();
    const channel = createBrowserChannel(hostObject);
    const received: CrossTabMessage[] = [];
    const stop = channel.subscribe((m) => received.push(m));

    fire(MESSAGE_KEY, JSON.stringify({ type: "signed-out", n: "1" }));
    fire(MESSAGE_KEY, JSON.stringify({ type: "org-selected", orgId: A, n: "2" }));
    fire(MESSAGE_KEY, null); // the removal after a post
    fire(MESSAGE_KEY, "not json");
    fire(MESSAGE_KEY, JSON.stringify({ type: "org-selected", orgId: "../x" }));
    fire("something-else", JSON.stringify({ type: "signed-out" }));
    fire(null, null); // localStorage.clear()
    expect(received).toEqual([{ type: "signed-out" }, { type: "org-selected", orgId: A }]);

    stop();
    expect(listeners.size).toBe(0);
  });

  it("with no storage either there is no channel, and nothing throws", () => {
    for (const host of [undefined, throwingHost()]) {
      const channel = createBrowserChannel(host);
      expect(() => channel.post({ type: "signed-out" })).not.toThrow();
      const stop = channel.subscribe(() => undefined);
      expect(() => stop()).not.toThrow();
    }
  });

  it("a storage that throws on write does not break posting", () => {
    const { hostObject } = setup();
    const broken: BrowserHost = {
      ...hostObject,
      localStorage: {
        getItem: () => null,
        setItem: () => {
          throw new Error("quota");
        },
        removeItem: () => undefined,
      },
    };
    expect(() => createBrowserChannel(broken).post({ type: "signed-out" })).not.toThrow();
  });
});

describe("createVisibilityListener", () => {
  it("fires on focus and when the document becomes visible, not when it becomes hidden", () => {
    const windowListeners = new Map<string, () => void>();
    const documentListeners = new Map<string, () => void>();
    const doc = {
      visibilityState: "hidden",
      addEventListener: (type: string, listener: () => void) =>
        documentListeners.set(type, listener),
      removeEventListener: (type: string) => documentListeners.delete(type),
    };
    const hostObject: BrowserHost = {
      document: doc,
      addEventListener: (type, listener) => windowListeners.set(type, listener as () => void),
      removeEventListener: (type) => windowListeners.delete(type),
    };
    const handler = vi.fn();
    const stop = createVisibilityListener(hostObject)(handler);
    documentListeners.get("visibilitychange")?.();
    expect(handler).not.toHaveBeenCalled();
    doc.visibilityState = "visible";
    documentListeners.get("visibilitychange")?.();
    windowListeners.get("focus")?.();
    expect(handler).toHaveBeenCalledTimes(2);
    stop();
    expect(windowListeners.size + documentListeners.size).toBe(0);
  });

  it("with no window it does nothing", () => {
    expect(() => createVisibilityListener(undefined)(() => undefined)()).not.toThrow();
  });
});
