// Typed configuration (P1-05). `loadConfig` is pure: it reads the object it is given, never process.env, never the disk.
//
// The messages name the variable and the rule, never the value, so a bad secret or a database URL with a password
// cannot reach a log through a startup error. Variables are documented in apps/api/README.md.
import { z } from "zod";

export const PS_ENVS = ["development", "test", "production"] as const;
export const SIGNUP_MODES = ["open", "invitation"] as const;
export const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"] as const;

export type PsEnv = (typeof PS_ENVS)[number];
export type SignupMode = (typeof SIGNUP_MODES)[number];
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  readonly env: PsEnv;
  readonly port: number;
  /** The app role (partnersync_app). Never BYPASSRLS. */
  readonly databaseUrl: string;
  /** The auth role (partnersync_auth), used by Better Auth in P1-06. */
  readonly authDatabaseUrl: string;
  readonly authSecret: string;
  readonly baseUrl: string;
  /** Normalised origins (scheme, host, port) allowed on cookie-authenticated requests that change data. */
  readonly trustedOrigins: readonly string[];
  readonly signupMode: SignupMode;
  /** Express `trust proxy` hop count, or false (the default) when nothing in front of the API is trusted. */
  readonly trustProxy: number | false;
  /**
   * The secret the web proxy (apps/web) sends in `x-ps-proxy-secret`. When set, a request that carries it may name the
   * visitor's address in `x-ps-client-ip`, and the rate limits count that address (rate-limit.ts). Undefined: the
   * header is ignored. Never logged, never echoed.
   */
  readonly proxySecret: string | undefined;
  readonly logLevel: LogLevel;
}

export class ConfigError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** Fixed messages only. No value from the input is ever put in a message. */
const databaseUrl = (name: string) =>
  z.string({ error: `${name} is required` }).refine(
    (value) => {
      try {
        const url = new URL(value);
        return url.protocol === "postgres:" || url.protocol === "postgresql:";
      } catch {
        return false;
      }
    },
    { error: `${name} must be a postgres:// or postgresql:// URL` },
  );

function originOrNull(value: string): string | null {
  if (value.includes("*")) return null; // `new URL` accepts a "*" in a host; a wildcard origin is never wanted
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Only a bare origin is accepted: no path, query, fragment, credentials or trailing slash.
    return url.origin === value ? value : null;
  } catch {
    return null;
  }
}

/** True for a secret made of one repeated character or one short repeated unit, or with very few distinct characters. */
export function isRepetitive(secret: string): boolean {
  if (new Set(secret).size < 10) return true;
  for (let period = 1; period <= secret.length / 2; period += 1) {
    if (
      secret.length % period === 0 &&
      secret.slice(0, period).repeat(secret.length / period) === secret
    ) {
      return true;
    }
  }
  return false;
}

const secret = z
  .string({ error: "BETTER_AUTH_SECRET is required" })
  .refine((value) => Buffer.byteLength(value, "utf8") >= 32, {
    error: "BETTER_AUTH_SECRET must be at least 32 bytes (for example `openssl rand -base64 48`)",
  })
  .refine((value) => !isRepetitive(value), {
    error:
      "BETTER_AUTH_SECRET is too repetitive: use random bytes (for example `openssl rand -base64 48`)",
  });

const rawEnv = z.object({
  PS_ENV: z.enum(PS_ENVS, { error: `PS_ENV must be one of ${PS_ENVS.join(", ")}` }),
  PORT: z
    .string()
    .regex(/^\d{1,5}$/, { error: "PORT must be a whole number" })
    .transform(Number)
    .refine((n) => n >= 1 && n <= 65535, { error: "PORT must be between 1 and 65535" })
    .default(4000),
  DATABASE_URL: databaseUrl("DATABASE_URL"),
  AUTH_DATABASE_URL: databaseUrl("AUTH_DATABASE_URL"),
  BETTER_AUTH_SECRET: secret,
  BASE_URL: z
    .string({ error: "BASE_URL is required" })
    .refine((value) => originOrNull(value) !== null, {
      error: "BASE_URL must be an http(s) origin without a path or trailing slash",
    }),
  TRUSTED_ORIGINS: z.string().default(""),
  // Safe by default: a forgotten variable never opens sign-up. Local development sets `open` explicitly.
  SIGNUP_MODE: z
    .enum(SIGNUP_MODES, { error: `SIGNUP_MODE must be one of ${SIGNUP_MODES.join(", ")}` })
    .default("invitation"),
  TRUST_PROXY: z
    .string()
    .regex(/^\d{1,2}$/, {
      error: "TRUST_PROXY must be a hop count (0 to 99); 0 or unset means off",
    })
    .transform(Number)
    .default(0),
  // Optional. Checked further down: in production it must be at least 32 bytes and not repetitive.
  PROXY_SHARED_SECRET: z.string({ error: "PROXY_SHARED_SECRET must be text" }).optional(),
  LOG_LEVEL: z
    .enum(LOG_LEVELS, { error: `LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}` })
    .default("info"),
});

/** Unset and empty are the same thing: a blank line in a .env file must not count as a value. */
function dropEmpty(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value.trim() !== "") out[key] = value.trim();
  }
  return out;
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const parsed = rawEnv.safeParse(dropEmpty(env));
  if (!parsed.success) {
    // issue.message is one of the fixed strings above (or Zod's own type message), never an echo of the input.
    throw new ConfigError(parsed.error.issues.map((issue) => issue.message));
  }
  const raw = parsed.data;
  const issues: string[] = [];

  const trustedOrigins: string[] = [];
  for (const entry of raw.TRUSTED_ORIGINS.split(",")) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    const origin = originOrNull(trimmed);
    if (origin === null) {
      issues.push(
        "TRUSTED_ORIGINS must be a comma-separated list of origins such as https://app.example.test (no path, no wildcard)",
      );
      break;
    }
    if (!trustedOrigins.includes(origin)) trustedOrigins.push(origin);
  }

  if (raw.PS_ENV === "production") {
    if (raw.SIGNUP_MODE === "open")
      issues.push("SIGNUP_MODE=open is not allowed when PS_ENV=production");
    if (trustedOrigins.length === 0)
      issues.push("TRUSTED_ORIGINS must not be empty when PS_ENV=production");
    if (!raw.BASE_URL.startsWith("https://"))
      issues.push("BASE_URL must be https when PS_ENV=production");
  }
  if (
    raw.PS_ENV === "production" &&
    raw.PROXY_SHARED_SECRET !== undefined &&
    (Buffer.byteLength(raw.PROXY_SHARED_SECRET, "utf8") < 32 ||
      isRepetitive(raw.PROXY_SHARED_SECRET))
  ) {
    issues.push(
      "PROXY_SHARED_SECRET must be at least 32 bytes of random text and not repetitive when PS_ENV=production (for example `openssl rand -base64 48`)",
    );
  }
  if (issues.length > 0) throw new ConfigError(issues);

  return Object.freeze({
    env: raw.PS_ENV,
    port: raw.PORT,
    databaseUrl: raw.DATABASE_URL,
    authDatabaseUrl: raw.AUTH_DATABASE_URL,
    authSecret: raw.BETTER_AUTH_SECRET,
    baseUrl: raw.BASE_URL,
    trustedOrigins: Object.freeze(trustedOrigins),
    signupMode: raw.SIGNUP_MODE,
    trustProxy: raw.TRUST_PROXY === 0 ? false : raw.TRUST_PROXY,
    proxySecret: raw.PROXY_SHARED_SECRET,
    logLevel: raw.LOG_LEVEL,
  });
}
