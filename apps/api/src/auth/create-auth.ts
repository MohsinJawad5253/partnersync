// The Better Auth instance (P1-06, ADR 0004). Credentials, sessions and bearer tokens only: organisations, roles and
// invitations are our own tables (ADR 0004 "Decision").
//
// Sources, all read 2026-12-30: the official docs https://www.better-auth.com/docs/reference/options (options),
// https://www.better-auth.com/docs/plugins/bearer (bearer, `requireSignature`),
// https://www.better-auth.com/docs/concepts/session-management (sessions, `expiresIn`, `updateAge`),
// https://www.better-auth.com/docs/concepts/database (database hooks), https://www.better-auth.com/docs/concepts/hooks
// (before and after hooks), https://www.better-auth.com/docs/adapters/postgresql#use-a-non-default-schema (schemaName),
// and the installed source of better-auth 1.7.32 and @better-auth/core 1.7.32 (the option type file
// `@better-auth/core/dist/types/init-options.d.mts` is the reference for every option name below).
//
// The ADR 0004 conditions, each tested in auth/create-auth.test.ts (on the options object) and in the *.db.test.ts files
// (on behaviour):
//   1. `bearer({ requireSignature: true })`, `verification.storeIdentifier: "hashed"`, `database.transaction: true`,
//      no `session.cookieCache`, `advanced.backgroundTasks.handler` never set.
//   2. The secret comes from configuration only (BETTER_AUTH_SECRET, at least 32 bytes); this module refuses a shorter one.
//   3. `disabledPaths` switches off `/request-password-reset` and `/reset-password` (and the rest of DISABLED_AUTH_PATHS).
//   4. In invitation mode the sign-up hook only validates; it never consumes.
//   5. The bootstrap script has its own path past the gate (bootstrap-scope.ts), not reachable over HTTP.
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { bearer } from "better-auth/plugins";
import type { AuthDatabase } from "@partnersync/db";
import type { Config } from "../config.js";
import { scrubString, type Logger } from "../logger.js";
import { inBootstrapScope } from "./bootstrap-scope.js";
import { AUTH_BASE_PATH, DISABLED_AUTH_PATHS } from "./endpoints.js";
import { INVITATION_HEADER, type InvitationCheck } from "./invitation-gate.js";
import { captureResetToken, RESET_TOKEN_LIFETIME_SECONDS } from "./reset-token.js";

/** 7 days, sliding: a session used after `updateAge` is extended to a full `expiresIn` again (task P1-06). */
export const SESSION_EXPIRES_IN_SECONDS = 60 * 60 * 24 * 7;
export const SESSION_UPDATE_AGE_SECONDS = 60 * 60 * 24;
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;
export const MIN_SECRET_BYTES = 32;

export type AuthConfig = Pick<
  Config,
  "authSecret" | "baseUrl" | "trustedOrigins" | "signupMode" | "env"
>;

export interface AuthDeps {
  config: AuthConfig;
  /** The Kysely dialect of the auth role's pool (`createAuthDatabase(...).dialect`, packages/db). */
  dialect: AuthDatabase["dialect"];
  /** Validates an invitation token for an email. Used only in `SIGNUP_MODE=invitation`. */
  invitationCheck: InvitationCheck;
  logger: Logger;
}

/** Marks the secret failure without echoing the secret. */
export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigError";
  }
}

/**
 * The options passed to `betterAuth`. Exposed so a test can read every ADR 0004 condition off the object that is
 * really used, instead of trusting a copy.
 */
export function buildAuthOptions(deps: AuthDeps): BetterAuthOptions {
  const { config, logger } = deps;
  if (Buffer.byteLength(config.authSecret, "utf8") < MIN_SECRET_BYTES) {
    throw new AuthConfigError(`BETTER_AUTH_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
  }

  return {
    // `dialect` form with `schemaName`: the only way to put the tables in ps_auth (docs, "use a non-default schema").
    // `transaction` is off by default in this form and must be set by hand (spikes/auth-rls/FINDINGS.md, finding f).
    database: {
      dialect: deps.dialect,
      type: "postgres",
      schemaName: "ps_auth",
      transaction: true,
    },
    baseURL: config.baseUrl,
    basePath: AUTH_BASE_PATH,
    secret: config.authSecret,
    // Better Auth's origin check (cookie-bearing requests, callback URLs) uses this exact list plus its own baseURL.
    trustedOrigins: [...config.trustedOrigins],
    telemetry: { enabled: false },
    // Nothing goes to the console. Better Auth's log lines pass through our logger, which scrubs emails, tokens and
    // credentials. Level "error": its warn and info lines name emails ("Sign-up attempt for existing email: ...").
    logger: {
      level: "error",
      log: (level, message, ...args) => {
        logger.error("better_auth_log", {
          level,
          message: scrubString(String(message)),
          detail: args,
        });
      },
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
      // One hour, Better Auth's own default, written out so the reset links of P1-09 read the same number.
      resetPasswordTokenExpiresIn: RESET_TOKEN_LIFETIME_SECONDS,
      // Every session of the person ends when a reset finishes (ADR 0004). With database transactions on, the password
      // change and the revocation are one transaction (init-options.d.mts, `revokeSessionsOnPasswordReset`).
      revokeSessionsOnPasswordReset: true,
      // No email provider (ADR 0018): the callback only hands the token to the call that asked for it, in this process.
      sendResetPassword: captureResetToken,
    },
    session: {
      expiresIn: SESSION_EXPIRES_IN_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
      // `cookieCache` is deliberately absent: revocation must be immediate (spikes/auth-rls/FINDINGS.md, finding b).
    },
    verification: { storeIdentifier: "hashed" },
    plugins: [bearer({ requireSignature: true })],
    disabledPaths: [...DISABLED_AUTH_PATHS],
    // Our own limiter (mount.ts) guards the endpoints we expose, keyed on the address Express reports. Better Auth's
    // own limiter reads X-Forwarded-For by default, which a client can forge, so it stays off.
    rateLimit: { enabled: false },
    advanced: {
      // Secure only in production: local development runs on http://localhost. Config refuses a non-https
      // BASE_URL in production.
      useSecureCookies: config.env === "production",
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" },
      // Better Auth switches its origin and CSRF checks off by itself when NODE_ENV is "test" (create-context.mjs:
      // `skipOriginCheck` defaults to `isTest()`). Setting both explicitly means no environment variable can turn the
      // checks off (a hosted process started with NODE_ENV=test would otherwise run without them).
      disableCSRFCheck: false,
      disableOriginCheck: false,
      // Do not read, trust or store a client address. Better Auth would take it from X-Forwarded-For (forgeable) and
      // write it into ps_auth.session. Our rate limits use `req.ip`, which honours TRUST_PROXY only when configured.
      ipAddress: { disableIpTracking: true },
      // `backgroundTasks.handler` is NEVER set: the reset token is captured in the same request only while
      // `sendResetPassword` is awaited (ADR 0004 condition 1).
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            if (deps.config.signupMode === "open") return;
            if (inBootstrapScope()) return; // the owner's bootstrap script, see bootstrap-scope.ts
            const header =
              context?.request?.headers?.get(INVITATION_HEADER) ??
              context?.headers?.get(INVITATION_HEADER) ??
              null;
            // `false` makes Better Auth refuse with FAILED_TO_CREATE_USER (400) and write no user row.
            if (!(await deps.invitationCheck(header, user.email))) return false;
            return;
          },
        },
      },
    },
    hooks: {
      // Password change ends every session, the current one too (task P1-06, ADR 0004). Better Auth cannot do that by
      // itself: `revokeOtherSessions: true` deletes the others and then creates a NEW session for the caller. So:
      //   before: force `revokeOtherSessions: true` (all old sessions go in the same transaction as the new password);
      //   after:  delete the user's remaining session (the new one), expire the cookie, and answer without a token.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/change-password") return;
        return { context: { body: { ...ctx.body, revokeOtherSessions: true } } };
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/change-password") return;
        const returned: unknown = ctx.context.returned;
        if (returned instanceof Error) return; // refused (wrong current password, too short): nothing changed
        const userId = ctx.context.newSession?.user.id ?? ctx.context.session?.user.id;
        if (userId === undefined) {
          throw new Error("change-password finished without a user id to revoke sessions for");
        }
        await ctx.context.internalAdapter.deleteUserSessions(userId);
        deleteSessionCookie(ctx);
        return ctx.json({ status: true });
      }),
    },
  } satisfies BetterAuthOptions;
}

export function createAuth(deps: AuthDeps) {
  return betterAuth(buildAuthOptions(deps));
}

export type PartnerSyncAuth = ReturnType<typeof createAuth>;
