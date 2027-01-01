// A link shown once (P1-12 part 2). The link lives in the in-memory store only (`link` key, wiped with the organisation's
// data), and goes away when the person closes the panel, leaves the page, switches organisation, signs out, or after
// this timeout, whichever comes first. It is never written to any storage, URL or log.
import type { OrgStore } from "./org-store";
import type { ShownLink } from "./org-data";

export const SHOWN_LINK_TIMEOUT_MS = 5 * 60 * 1000;

export interface Timers {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

/** Clears `link` from the store after the timeout, if it is still the one shown. Returns the function that cancels it. */
export function scheduleLinkClear(
  store: Pick<OrgStore, "getOrgData" | "clearOrgData">,
  link: ShownLink,
  timeoutMs: number = SHOWN_LINK_TIMEOUT_MS,
  timers: Timers = {
    setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
  },
): () => void {
  const id = timers.setTimeout(() => {
    if (store.getOrgData("link") === link) store.clearOrgData("link");
  }, timeoutMs);
  return () => timers.clearTimeout(id);
}
