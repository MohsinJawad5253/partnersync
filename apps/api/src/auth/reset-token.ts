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

/**
 * How long Better Auth keeps a reset token valid: one hour, which is its own default (`resetPasswordTokenExpiresIn || 3600`
 * in better-auth 1.7.32 dist/api/routes/password.mjs, read 2026-12-30). create-auth.ts sets the option to this constant
 * explicitly, so the value cannot drift, and the reset links of P1-09 expire at the same moment as the token behind them.
 * The value is NOT changed by P1-09.
 */
export const RESET_TOKEN_LIFETIME_SECONDS = 60 * 60;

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
 * What the reset-link routes (P1-09) need of Better Auth: ask for a token, and finish a reset with one. Both are server
 * side calls; the matching HTTP endpoints stay switched off (auth/endpoints.ts). The real `auth` object fits.
 */
export interface ResetAuth extends ResetRequester {
  api: ResetRequester["api"] & {
    resetPassword(input: { body: { token: string; newPassword: string } }): Promise<unknown>;
  };
}

/** Used when an application is built without Better Auth (unit tests): any use fails closed. */
export const unavailableResetAuth: ResetAuth = {
  api: {
    requestPasswordReset: () => Promise.reject(new Error("Better Auth is not configured")),
    resetPassword: () => Promise.reject(new Error("Better Auth is not configured")),
  },
};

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
