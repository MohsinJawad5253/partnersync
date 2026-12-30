// The Better Auth endpoints this API exposes over HTTP, and the ones it switches off (P1-06, ADR 0004, ADR 0025).
//
// Better Auth 1.7.32 registers every endpoint of its core (and of every plugin) on its HTTP router. The only switch it
// has is `disabledPaths`, an exact string match on the path with no method and no `:param` support (read in
// better-auth/dist/api/index.mjs, `onRequest`, 2026-12-30). So two layers keep an endpoint we did not choose closed:
//   1. mount.ts lets through only the exact (method, path) pairs in ALLOWED_AUTH_ENDPOINTS and answers everything else
//      with the generic 404 BEFORE Better Auth sees the request. This is deny by default: a new endpoint added by a
//      library upgrade or by a changed option is closed until someone lists it here.
//   2. `disabledPaths` (DISABLED_AUTH_PATHS) closes the paths we know about inside Better Auth as well.
// The test `auth/endpoints.test.ts` enumerates the endpoints the installed library really exposes and compares them
// with an allowlist written out again in the test, so changing this file alone cannot pass it.
//
// Not exposed, on purpose: anything that changes the email (`/change-email`), deletes the user (`/delete-user`), links
// accounts or signs in with a social provider (`/sign-in/social`, `/link-social`, `/callback/:id`, `/unlink-account`),
// lists or revokes sessions by id (`/list-sessions`, `/revoke-*`), verifies an email (no email provider exists), lets
// the client rewrite the user or session (`/update-user`, `/update-session`), exposes tokens (`/get-access-token`,
// `/refresh-token`), checks a password as an oracle (`/verify-password`), or runs the public reset flow
// (`/request-password-reset`, `/reset-password`, `GET /reset-password/:token`): resets are Admin-created links built in
// P1-09 (ADR 0004 condition 3).

export const AUTH_BASE_PATH = "/v1/auth";

export type AuthMarking = "public" | "session";

export interface AllowedAuthEndpoint {
  readonly method: "GET" | "POST";
  /** Relative to AUTH_BASE_PATH. */
  readonly path: string;
  /**
   * `public`: anyone may call it (it checks the credentials itself). `session`: it acts on the caller's own session,
   * and answers without one (get-session returns null, sign-out is idempotent, change-password refuses).
   */
  readonly auth: AuthMarking;
  /** Which of the mount's rate limits guards it. */
  readonly limit: "signIn" | "signUp" | "changePassword" | "session";
}

export const ALLOWED_AUTH_ENDPOINTS: readonly AllowedAuthEndpoint[] = Object.freeze([
  { method: "POST", path: "/sign-up/email", auth: "public", limit: "signUp" },
  { method: "POST", path: "/sign-in/email", auth: "public", limit: "signIn" },
  { method: "POST", path: "/sign-out", auth: "session", limit: "session" },
  { method: "GET", path: "/get-session", auth: "session", limit: "session" },
  { method: "POST", path: "/change-password", auth: "session", limit: "changePassword" },
]);

/**
 * Every other path Better Auth 1.7.32 registers that a plain string can name (`/callback/:id`,
 * `/reset-password/:token` and `/delete-user/callback` are closed by the mount's allowlist only).
 * `/request-password-reset` and `/reset-password` are the two ADR 0004 requires.
 */
export const DISABLED_AUTH_PATHS: readonly string[] = Object.freeze([
  "/request-password-reset",
  "/reset-password",
  "/sign-in/social",
  "/verify-password",
  "/verify-email",
  "/send-verification-email",
  "/change-email",
  "/update-session",
  "/update-user",
  "/delete-user",
  "/delete-user/callback",
  "/list-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/link-social",
  "/list-accounts",
  "/unlink-account",
  "/refresh-token",
  "/get-access-token",
  "/account-info",
  "/ok",
  "/error",
]);

const allowed = new Set(ALLOWED_AUTH_ENDPOINTS.map((e) => `${e.method} ${e.path}`));

/** True only for an exact method and path (no trailing slash, no case folding, no encoding games). */
export function isAllowedAuthRequest(method: string, relativePath: string): boolean {
  return allowed.has(`${method} ${relativePath}`);
}

export function findAllowedEndpoint(
  method: string,
  relativePath: string,
): AllowedAuthEndpoint | undefined {
  return ALLOWED_AUTH_ENDPOINTS.find((e) => e.method === method && e.path === relativePath);
}
