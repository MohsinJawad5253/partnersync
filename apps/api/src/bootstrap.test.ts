// The bootstrap script's input handling (no database needed: every case here stops before a pool exists).
import { describe, expect, it } from "vitest";
import { runBootstrap } from "./bootstrap.js";
import { testEnv } from "./test-support/app.js";

const PASSWORD = "very-private-password-1";
const EMAIL = "first.admin@example.test";

const valid = (overrides: Record<string, string | undefined> = {}) =>
  ({
    ...testEnv({ SIGNUP_MODE: "invitation" }),
    BOOTSTRAP_ORG_NAME: "Example Organisation",
    BOOTSTRAP_ADMIN_EMAIL: EMAIL,
    BOOTSTRAP_ADMIN_PASSWORD: PASSWORD,
    BOOTSTRAP_DATABASE_URL: "postgres://migrator:migrator-pass@127.0.0.1:1/none",
    ...overrides,
  }) as Record<string, string | undefined>;

async function run(env: Record<string, string | undefined>, args: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBootstrap(
    env,
    { out: (l) => void out.push(l), err: (l) => void err.push(l) },
    { args },
  );
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("bootstrap refuses bad input before touching a database, and never echoes a value", () => {
  it("takes no command line arguments (they would show up in process lists and shell history)", async () => {
    const result = await run(valid(), [PASSWORD]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("takes no arguments");
    expect(result.err + result.out).not.toContain(PASSWORD);
  });

  it.each([
    ["BOOTSTRAP_ORG_NAME", undefined, /BOOTSTRAP_ORG_NAME/],
    ["BOOTSTRAP_ORG_NAME", "   ", /BOOTSTRAP_ORG_NAME/],
    ["BOOTSTRAP_ORG_NAME", "x".repeat(201), /BOOTSTRAP_ORG_NAME/],
    ["BOOTSTRAP_ADMIN_EMAIL", undefined, /BOOTSTRAP_ADMIN_EMAIL/],
    ["BOOTSTRAP_ADMIN_EMAIL", "not-an-email", /BOOTSTRAP_ADMIN_EMAIL/],
    ["BOOTSTRAP_ADMIN_PASSWORD", undefined, /BOOTSTRAP_ADMIN_PASSWORD/],
    ["BOOTSTRAP_ADMIN_PASSWORD", "short-pw", /at least 12/],
    ["BOOTSTRAP_ADMIN_PASSWORD", "p".repeat(129), /at most 128/],
    ["BOOTSTRAP_DATABASE_URL", undefined, /BOOTSTRAP_DATABASE_URL/],
    ["BOOTSTRAP_DATABASE_URL", "mysql://x", /postgres/],
    ["BETTER_AUTH_SECRET", "too-short", /32 bytes/],
    ["AUTH_DATABASE_URL", undefined, /AUTH_DATABASE_URL/],
  ] as const)("%s = %j", async (name, value, message) => {
    const env = valid({ [name]: value });
    const result = await run(env);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(message);
    expect(result.out).toBe("");
    for (const secret of [PASSWORD, EMAIL, "migrator-pass", "short-pw", "too-short"]) {
      expect(result.err).not.toContain(secret);
    }
  });

  it("refuses production with open sign-up exactly as the API does", async () => {
    const result = await run(
      valid({
        PS_ENV: "production",
        SIGNUP_MODE: "open",
        BASE_URL: "https://api.example.test",
        TRUSTED_ORIGINS: "https://app.example.test",
      }),
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("SIGNUP_MODE=open is not allowed");
  });

  it("an empty variable counts as unset", async () => {
    const result = await run(valid({ BOOTSTRAP_ADMIN_PASSWORD: "" }));
    expect(result.code).toBe(1);
    expect(result.err).toContain("BOOTSTRAP_ADMIN_PASSWORD is required");
  });
});
