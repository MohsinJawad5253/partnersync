// Invitation and reset tokens travel in the URL FRAGMENT (`/invite#<token>`, `/reset#<token>`) (P1-12).
//
// A fragment is never sent to any server, never written into the Referer header and, once removed from the address bar,
// is not in the browser's history entry either. `takeFragmentToken`:
//   1. reads `location.hash`;
//   2. removes it from the address bar at once (`history.replaceState` to the same path and query, keeping the history
//      state Next.js uses), even when the value is not a token, so nothing lingers;
//   3. returns the token (or null). The caller keeps it IN MEMORY ONLY (React state or lib/pending-invitation.ts): this
//      module never touches localStorage, sessionStorage, cookies, IndexedDB or the console, and fragment-token.test.ts
//      fails if it starts to.
//
// The shape check is only a guard against garbage: the API decides whether a token is valid.

/** `A-Z a-z 0-9 _ - .` (the dot is in the reset token `<organisation>.<link>.<secret>`), at most 300 characters. */
const TOKEN_SHAPE = /^[A-Za-z0-9_.-]{1,300}$/;

/** The parts of `window` this module uses, so a test can pass a fake. */
export interface FragmentWindow {
  location: { hash: string; pathname: string; search: string };
  history: {
    state: unknown;
    replaceState(data: unknown, unused: string, url?: string | null): void;
  };
}

export function takeFragmentToken(win: FragmentWindow): string | null {
  const hash = win.location.hash;
  if (hash === "" || hash === "#") return null;
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  win.history.replaceState(win.history.state, "", `${win.location.pathname}${win.location.search}`);
  return TOKEN_SHAPE.test(value) ? value : null;
}
