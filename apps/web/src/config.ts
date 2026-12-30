// Typed configuration of the web server (P1-12). `loadWebConfig` is pure: it reads the object it is given, never
// process.env and never the disk. The messages name the variable and the rule, never the value, so a bad secret or an
// address cannot reach a log through a startup error. Variables are documented in apps/web/README.md.
import { z } from "zod";

export const WEB_ENVS = ["development", "test", "production"] as const;
export type WebEnv = (typeof WEB_ENVS)[number];

/** Where the proxy reads the visitor's address from. Never from a header the visitor can write, unless that header is
 * the one the hosting platform sets and overwrites (an operator decision, documented in the README). */
export type ClientIpSource = { kind: "socket" } | { kind: "header"; name: string };

export interface WebConfig {
  readonly env: WebEnv;
  /** The ONE upstream: an http(s) origin, no path. The proxy appends `/v1/...` to it. Never taken from a request. */
  readonly apiBaseUrl: string;
  /** The origin the browser uses for this app. Must be in the API's TRUSTED_ORIGINS. */
  readonly webOrigin: string;
  readonly clientIpSource: ClientIpSource;
  /** Sent to the API in `x-ps-proxy-secret`. Undefined only outside production: then no client address is sent. */
  readonly proxySecret: string | undefined;
}

export class WebConfigError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "WebConfigError";
    this.issues = issues;
  }
}

const DEV_DEFAULTS = { API_BASE_URL: "http://localhost:4000", WEB_ORIGIN: "http://localhost:3000" };

function originOrNull(value: string): string | null {
  if (value.includes("*")) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // A bare origin only: no path, query, fragment, credentials or trailing slash.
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

/** Headers the proxy sets itself or that would make no sense as an address source. */
const FORBIDDEN_SOURCE_HEADERS =
  /^(x-ps-|cookie$|authorization$|origin$|host$|referer$|user-agent$)/;

export function parseClientIpSource(value: string): ClientIpSource | null {
  if (value === "socket") return { kind: "socket" };
  const match = /^header:([A-Za-z0-9-]{1,64})$/.exec(value);
  const name = match?.[1]?.toLowerCase();
  if (name === undefined || FORBIDDEN_SOURCE_HEADERS.test(name)) return null;
  return { kind: "header", name };
}

const rawEnv = z.object({
  // Which rules apply (like PS_ENV of the API). Unset: NODE_ENV decides, so a built app (`next start` sets
  // NODE_ENV=production) is strict unless someone says otherwise, and a hosted instance that forgets PS_ENV is strict.
  // Local runs of the built app on http://localhost (the browser tests) set PS_ENV=development.
  PS_ENV: z.enum(WEB_ENVS, { error: `PS_ENV must be one of ${WEB_ENVS.join(", ")}` }).optional(),
  NODE_ENV: z
    .enum(WEB_ENVS, { error: `NODE_ENV must be one of ${WEB_ENVS.join(", ")}` })
    .optional(),
  API_BASE_URL: z.string().optional(),
  WEB_ORIGIN: z.string().optional(),
  CLIENT_IP_SOURCE: z.string().optional(),
  PROXY_SHARED_SECRET: z.string().optional(),
});

/** Unset and empty are the same thing: a blank line in a .env file must not count as a value. */
function dropEmpty(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value.trim() !== "") out[key] = value.trim();
  }
  return out;
}

export function loadWebConfig(env: Readonly<Record<string, string | undefined>>): WebConfig {
  const parsed = rawEnv.safeParse(dropEmpty(env));
  if (!parsed.success) {
    // Only the fixed messages of the PS_ENV and NODE_ENV rules above can come out of here, never an echo of the input.
    throw new WebConfigError(parsed.error.issues.map((issue) => issue.message));
  }
  const raw = parsed.data;
  const mode: WebEnv = raw.PS_ENV ?? raw.NODE_ENV ?? "development";
  const production = mode === "production";
  const issues: string[] = [];

  if (production) {
    for (const name of [
      "API_BASE_URL",
      "WEB_ORIGIN",
      "CLIENT_IP_SOURCE",
      "PROXY_SHARED_SECRET",
    ] as const) {
      if (raw[name] === undefined) issues.push(`${name} is required in production`);
    }
  }

  const apiBaseUrl = raw.API_BASE_URL ?? (production ? undefined : DEV_DEFAULTS.API_BASE_URL);
  if (apiBaseUrl !== undefined && originOrNull(apiBaseUrl) === null) {
    issues.push("API_BASE_URL must be an http(s) origin without a path or trailing slash");
  } else if (production && apiBaseUrl !== undefined && !apiBaseUrl.startsWith("https://")) {
    issues.push("API_BASE_URL must be https in production");
  }

  const webOrigin = raw.WEB_ORIGIN ?? (production ? undefined : DEV_DEFAULTS.WEB_ORIGIN);
  if (webOrigin !== undefined && originOrNull(webOrigin) === null) {
    issues.push("WEB_ORIGIN must be an http(s) origin without a path or trailing slash");
  } else if (production && webOrigin !== undefined && !webOrigin.startsWith("https://")) {
    issues.push("WEB_ORIGIN must be https in production");
  }

  let clientIpSource: ClientIpSource = { kind: "socket" };
  if (raw.CLIENT_IP_SOURCE !== undefined) {
    const source = parseClientIpSource(raw.CLIENT_IP_SOURCE);
    if (source === null) {
      issues.push(
        "CLIENT_IP_SOURCE must be `socket` or `header:<name>` (a plain header name, not cookie, authorization or x-ps-*)",
      );
    } else {
      clientIpSource = source;
    }
  }

  const secret = raw.PROXY_SHARED_SECRET;
  if (
    secret !== undefined &&
    production &&
    (Buffer.byteLength(secret, "utf8") < 32 || isRepetitive(secret))
  ) {
    issues.push(
      "PROXY_SHARED_SECRET must be at least 32 bytes of random text and not repetitive in production (for example `openssl rand -base64 48`)",
    );
  }

  if (issues.length > 0 || apiBaseUrl === undefined || webOrigin === undefined) {
    throw new WebConfigError(issues);
  }

  return Object.freeze({
    env: mode,
    apiBaseUrl,
    webOrigin,
    clientIpSource: Object.freeze(clientIpSource),
    proxySecret: secret,
  });
}
