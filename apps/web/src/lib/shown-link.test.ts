// A link shown once goes away after a timeout, and not before (P1-12 part 2). Fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShownLink } from "./org-data";
import { SHOWN_LINK_TIMEOUT_MS, scheduleLinkClear } from "./shown-link";

function fakeStore() {
  const held = new Map<string, unknown>();
  return {
    held,
    getOrgData: ((key: string) => held.get(key)) as never,
    clearOrgData: ((key: string) => held.delete(key)) as never,
  };
}

const link = (): ShownLink => ({
  kind: "reset",
  link: `https://app.example.test/reset#${"y".repeat(40)}`,
  expiresAt: "2026-02-01T00:00:00.000Z",
  subject: "someone",
});

describe("scheduleLinkClear", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("clears the link after the timeout, not before", () => {
    const store = fakeStore();
    const shown = link();
    store.held.set("link", shown);
    scheduleLinkClear(store, shown);
    vi.advanceTimersByTime(SHOWN_LINK_TIMEOUT_MS - 1);
    expect(store.held.has("link")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(store.held.has("link")).toBe(false);
  });

  it("does not clear a newer link that replaced it", () => {
    const store = fakeStore();
    const first = link();
    scheduleLinkClear(store, first, 1000);
    store.held.set("link", first);
    const second = link();
    store.held.set("link", second);
    vi.advanceTimersByTime(1000);
    expect(store.held.get("link")).toBe(second);
  });

  it("can be cancelled (the panel was closed)", () => {
    const store = fakeStore();
    const shown = link();
    store.held.set("link", shown);
    const cancel = scheduleLinkClear(store, shown, 1000);
    cancel();
    vi.advanceTimersByTime(10_000);
    expect(store.held.has("link")).toBe(true);
  });

  it("the default is a few minutes", () => {
    expect(SHOWN_LINK_TIMEOUT_MS).toBe(5 * 60 * 1000);
  });
});
