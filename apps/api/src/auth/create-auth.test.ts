// The configuration test of ADR 0004 (task P1-06): it reads every condition off the options object the API really passes
// to Better Auth, so changing one of them fails here. Behaviour that cannot be read off the object (a raw database token
// refused, no token in the database) is tested against a real database in auth.http.db.test.ts.
import { createAuthDatabase } from "@partnersync/db";
import type { BetterAuthOptions } from "better-auth";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";
import { silentLogger } from "../logger.js";
import { randomSecret, testConfig, testEnv } from "../test-support/app.js";
import { runInBootstrapScope } from "./bootstrap-scope.js";
import {
  AuthConfigError,
  buildAuthOptions,
  MAX_PASSWORD_LENGTH,
  SESSION_EXPIRES_IN_SECONDS,
  SESSION_UPDATE_AGE_SECONDS,
  type AuthConfig,
} from "./create-auth.js";
import { DISABLED_AUTH_PATHS } from "./endpoints.js";
import type { InvitationCheck } from "./invitation-gate.js";
import { captureResetToken, RESET_TOKEN_LIFETIME_SECONDS } from "./reset-token.js";

const database = createAuthDatabase({ connectionString: "postgres://x:y@127.0.0.1:1/none" });
afterAll(() => database.end());

function options(
  config: AuthConfig = testConfig(),
  check: InvitationCheck = vi.fn(async () => true),
) {
  return buildAuthOptions({
    config,
    dialect: database.dialect,
    invitationCheck: check,
    logger: silentLogger,
  });
}

describe("ADR 0004 conditions, on the real options object", () => {
  it("condition 1a: bearer({ requireSignature: true })", () => {
    const bearerPlugin = options().plugins?.find((plugin) => plugin.id === "bearer");
    expect(bearerPlugin).toBeDefined();
    expect((bearerPlugin as { options?: { requireSignature?: boolean } }).options).toEqual({
      requireSignature: true,
    });
  });

  it("condition 1b: verification.storeIdentifier is hashed", () => {
    expect(options().verification?.storeIdentifier).toBe("hashed");
  });

  it("condition 1c: database.transaction is true, in the ps_auth schema, on postgres", () => {
    const db = options().database as {
      transaction?: boolean;
      schemaName?: string;
      type?: string;
      dialect?: unknown;
    };
    expect(db.transaction).toBe(true);
    expect(db.schemaName).toBe("ps_auth");
    expect(db.type).toBe("postgres");
    expect(db.dialect).toBe(database.dialect);
  });

  it("condition 1d: the cookie cache is off (revocation is immediate)", () => {
    const session = options().session ?? {};
    expect("cookieCache" in session).toBe(false);
    expect((session as { cookieCache?: unknown }).cookieCache).toBeUndefined();
    expect(session.disableSessionRefresh).not.toBe(true);
    expect(session.storeSessionInDatabase).toBeUndefined();
  });

  it("condition 1e: advanced.backgroundTasks is never set", () => {
    const advanced = options().advanced ?? {};
    expect("backgroundTasks" in advanced).toBe(false);
    expect(advanced.backgroundTasks).toBeUndefined();
  });

  it("condition 2: the secret is the configured one, and a short one is refused without being echoed", () => {
    const config = testConfig();
    expect(options(config).secret).toBe(config.authSecret);
    const short = "short-secret-value-x";
    expect(() => options({ ...config, authSecret: short })).toThrow(AuthConfigError);
    try {
      options({ ...config, authSecret: short });
    } catch (error) {
      expect(String(error)).not.toContain(short);
    }
    // 31 bytes is refused, 32 accepted
    expect(() => options({ ...config, authSecret: "x".repeat(31) })).toThrow(AuthConfigError);
    expect(() => options({ ...config, authSecret: "x".repeat(32) })).not.toThrow();
  });

  it("condition 2: the application refuses to start with a short secret (configuration)", () => {
    expect(() => loadConfig(testEnv({ BETTER_AUTH_SECRET: "a".repeat(31) }))).toThrow(/32 bytes/);
    expect(() => loadConfig(testEnv({ BETTER_AUTH_SECRET: undefined }))).toThrow(
      /BETTER_AUTH_SECRET/,
    );
  });

  it("condition 3: disabledPaths closes the public reset endpoints (and the others of endpoints.ts)", () => {
    const disabled = options().disabledPaths ?? [];
    expect(disabled).toContain("/request-password-reset");
    expect(disabled).toContain("/reset-password");
    expect(disabled).toEqual([...DISABLED_AUTH_PATHS]);
  });
});

describe("the rest of the P1-06 configuration", () => {
  it("sessions last 7 days and slide: updateAge 1 day", () => {
    const { session } = options();
    expect(session?.expiresIn).toBe(60 * 60 * 24 * 7);
    expect(session?.expiresIn).toBe(SESSION_EXPIRES_IN_SECONDS);
    expect(session?.updateAge).toBe(60 * 60 * 24);
    expect(session?.updateAge).toBe(SESSION_UPDATE_AGE_SECONDS);
  });

  it("passwords: email and password on, at least 12 characters, sessions revoked on reset, reset token captured in memory", () => {
    const emailAndPassword = options().emailAndPassword;
    expect(emailAndPassword?.enabled).toBe(true);
    expect(emailAndPassword?.minPasswordLength).toBe(12);
    expect(emailAndPassword?.revokeSessionsOnPasswordReset).toBe(true);
    expect(emailAndPassword?.sendResetPassword).toBe(captureResetToken);
    // P1-09: the reset link expires with the Better Auth token behind it; the lifetime is one hour (its default).
    expect(emailAndPassword?.maxPasswordLength).toBe(MAX_PASSWORD_LENGTH);
    expect(emailAndPassword?.resetPasswordTokenExpiresIn).toBe(RESET_TOKEN_LIFETIME_SECONDS);
    expect(RESET_TOKEN_LIFETIME_SECONDS).toBe(3600);
    expect(emailAndPassword?.requireEmailVerification).not.toBe(true);
    expect(emailAndPassword?.disableSignUp).not.toBe(true);
  });

  it("cookies: httpOnly, sameSite lax, secure only in production", () => {
    const dev = options().advanced;
    expect(dev?.defaultCookieAttributes).toEqual({ httpOnly: true, sameSite: "lax" });
    expect(dev?.useSecureCookies).toBe(false);
    const production = loadConfig(
      testEnv({
        PS_ENV: "production",
        BASE_URL: "https://api.example.test",
        TRUSTED_ORIGINS: "https://app.example.test",
        SIGNUP_MODE: "invitation",
        BETTER_AUTH_SECRET: randomSecret(),
      }),
    );
    expect(options(production).advanced?.useSecureCookies).toBe(true);
  });

  it("Better Auth's CSRF and origin checks are switched on explicitly (its default turns them off under NODE_ENV=test)", () => {
    const advanced = options().advanced;
    expect(advanced?.disableCSRFCheck).toBe(false);
    expect(advanced?.disableOriginCheck).toBe(false);
  });

  it("trusted origins, base URL and path come from configuration", () => {
    const config = testConfig({ TRUSTED_ORIGINS: "https://a.example.test,https://b.example.test" });
    const built = options(config);
    expect(built.trustedOrigins).toEqual(["https://a.example.test", "https://b.example.test"]);
    expect(built.baseURL).toBe(config.baseUrl);
    expect(built.basePath).toBe("/v1/auth");
  });

  it("no client address is trusted or stored, and our limiter replaces Better Auth's", () => {
    const built = options();
    expect(built.advanced?.ipAddress?.disableIpTracking).toBe(true);
    expect(built.rateLimit?.enabled).toBe(false);
    expect(built.advanced?.trustedProxyHeaders).toBeUndefined();
  });

  it("telemetry is off", () => {
    expect(options().telemetry?.enabled).toBe(false);
  });

  it("has no social providers, no extra plugins and no additional user fields", () => {
    const built: BetterAuthOptions = options();
    expect(built.socialProviders).toBeUndefined();
    expect(built.plugins?.map((plugin) => plugin.id)).toEqual(["bearer"]);
    expect(built.user).toBeUndefined();
    expect(built.account).toBeUndefined();
  });
});

describe("the sign-up hook (databaseHooks.user.create.before)", () => {
  const user = { email: "person@example.test" } as never;
  const headers = (value?: string) =>
    new Headers(value === undefined ? {} : { "x-invitation-token": value });
  type Hook = (user: never, context: unknown) => Promise<unknown>;
  const hookOf = (built: BetterAuthOptions): Hook =>
    built.databaseHooks?.user?.create?.before as unknown as Hook;

  it("open mode lets everyone through and never asks the database", async () => {
    const check = vi.fn(async () => false);
    const hook = hookOf(options(testConfig({ SIGNUP_MODE: "open" }), check));
    expect(await hook(user, { request: { headers: headers() } })).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });

  it("invitation mode: refuses with no header, passes the header value and the email to the check", async () => {
    const check = vi.fn(async (token: string | null) => token === "good");
    const hook = hookOf(options(testConfig({ SIGNUP_MODE: "invitation" }), check));
    expect(await hook(user, { request: { headers: headers() } })).toBe(false);
    expect(await hook(user, { request: { headers: headers("bad") } })).toBe(false);
    expect(await hook(user, { request: { headers: headers("good") } })).toBeUndefined();
    // a server-side call that passes headers works the same way; one without headers or request is refused
    expect(await hook(user, { headers: headers("good") })).toBeUndefined();
    expect(await hook(user, {})).toBe(false);
    expect(await hook(user, null)).toBe(false);
    expect(check).toHaveBeenCalledWith("good", "person@example.test");
  });

  it("invitation mode: a check that rejects does not let the sign-up through", async () => {
    const check = vi.fn(async () => {
      throw new Error("database down");
    });
    const hook = hookOf(options(testConfig({ SIGNUP_MODE: "invitation" }), check));
    await expect(hook(user, { request: { headers: headers("good") } })).rejects.toThrow();
  });

  it("only the bootstrap scope bypasses the gate, and only inside it", async () => {
    const check = vi.fn(async () => false);
    const hook = hookOf(options(testConfig({ SIGNUP_MODE: "invitation" }), check));
    expect(await hook(user, {})).toBe(false);
    expect(await runInBootstrapScope(() => hook(user, {}))).toBeUndefined();
    expect(await hook(user, {})).toBe(false); // the scope ended with the call
    expect(check).toHaveBeenCalledTimes(2); // the two calls outside the scope; inside it the check is not even asked
  });
});
