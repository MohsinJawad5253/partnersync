// An invitation token held in MEMORY while the person moves between pages (P1-12).
//
// A person who opens `/invite#<token>` may first have to sign in or create an account. The token was removed from the
// address bar when it was read, so it must survive a client-side navigation: a module variable does (Next.js soft
// navigation keeps the JavaScript module alive) and a page reload or a new tab does not, which is the point: it is never
// written to localStorage, sessionStorage, a cookie, IndexedDB or a URL. If it is lost the person opens the link again.
//
// A page calls `clear` as soon as the flow is finished (accepted, refused for good, or left), so a token is used for one
// flow and then forgotten. Nothing here logs.

let pending: string | null = null;
let autoAccept = false;

export function setPendingInvitation(token: string): void {
  pending = token;
}

/** Returns the held token (or null) without clearing it, for a page that may render twice. */
export function peekPendingInvitation(): string | null {
  return pending;
}

export function clearPendingInvitation(): void {
  pending = null;
  autoAccept = false;
}

/** Set right after sign-up: the accept page then accepts at once instead of waiting for a click. */
export function requestAutoAccept(): void {
  autoAccept = true;
}

/** True once, then false again. */
export function takeAutoAccept(): boolean {
  const value = autoAccept;
  autoAccept = false;
  return value;
}
