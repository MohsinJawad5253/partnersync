// Capturing a reset token on the server (ADR 0004 condition 3; P1-09 builds the Admin reset link on top of this).
//
// Better Auth hands the token it creates to `emailAndPassword.sendResetPassword`. We have no email provider, and the
// callback must not deliver the token anywhere. It writes the token into the store of the CURRENT call only (an
// AsyncLocalStorage scope opened by `requestResetToken`) and does nothing else: no log, no network, no database. Called
// outside such a scope the token is dropped, so a stray call (there is none over HTTP: `/request-password-reset` is
// disabled) leaves no copy.
//
// This only works because the callback is awaited inside `auth.api.requestPasswordReset` (ADR 0004 condition 1: never
// set `advanced.backgroundTasks.handler`). The spike measured it (spikes/auth-rls/FINDINGS.md, finding e).
import { AsyncLocalStorage } from "node:async_hooks";

interface Capture {
  token?: string;
}

const captures = new AsyncLocalStorage<Capture>();

/** The `sendResetPassword` callback given to Better Auth. */
export async function captureResetToken(data: { token: string }): Promise<void> {
  const store = captures.getStore();
  if (store !== undefined) store.token = data.token;
}

/** The part of the Better Auth API this module needs, so tests and P1-09 can pass the real one. */
export interface ResetRequester {
  api: {
    requestPasswordReset(input: { body: { email: string } }): Promise<unknown>;
  };
}

/**
 * Asks Better Auth for a reset token for this email and returns it, or null when no user has that email (Better Auth
 * answers the same way in both cases, and so does this). The token is the caller's to handle: show it once, store only
 * its hash, never log it.
 */
export async function requestResetToken(
  auth: ResetRequester,
  email: string,
): Promise<string | null> {
  const capture: Capture = {};
  await captures.run(capture, () => auth.api.requestPasswordReset({ body: { email } }));
  return capture.token ?? null;
}
