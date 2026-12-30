// JSON-lines logger with an injectable sink (P1-05). One object per line on stdout by default.
//
// Two layers keep secrets out of the log (ADR 0025, owner rule 6):
//   1. By key: a field whose name looks sensitive (authorization, cookie, token, password, secret, email, ...)
//      is replaced by "[redacted]" whatever its value is.
//   2. By content: every string is scrubbed for email-like text, "Bearer ..." values, credentials inside URLs
//      and long token-like runs of characters (24 or more of A-Z a-z 0-9 _ -). UUIDs are kept: they are ids.
// The request logger (middleware.ts) never passes a body, a query string or a raw path to this module.
import type { LogLevel } from "./config.js";

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Receives one JSON line without the trailing newline. Default: stdout. */
  sink?: (line: string) => void;
  now?: () => Date;
}

const ORDER: Record<Exclude<LogLevel, "silent">, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export const REDACTED = "[redacted]";

const SENSITIVE_KEY =
  /authorization|cookie|token|password|passwd|secret|e-?mail|api[-_]?key|session|signature|database[-_]?url|connection|credential|otp|code_verifier/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /[^\s@<>"',;()[\]]+@[^\s@<>"',;()[\]]+\.[^\s@<>"',;()[\]]+/g;
const BEARER = /\b(Bearer|Basic)\s+[^\s"']+/gi;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const TOKEN_RUN = /[A-Za-z0-9_-]{24,}/g;

export function scrubString(value: string): string {
  return value
    .replace(URL_CREDENTIALS, `$1${REDACTED}@`)
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(EMAIL, REDACTED)
    .replace(TOKEN_RUN, (run) => (UUID.test(run) ? run : REDACTED));
}

const MAX_DEPTH = 6;

export function sanitize(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message),
      stack: scrubString(value.stack ?? ""),
    };
  }
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (typeof value === "object") {
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "[binary]";
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : sanitize(item, depth + 1);
    }
    return out;
  }
  return `[${typeof value}]`;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? "info";
  const sink = options.sink ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());

  const write = (name: Exclude<LogLevel, "silent">, event: string, fields: LogFields = {}) => {
    if (level === "silent" || ORDER[name] < ORDER[level]) return;
    const safe = sanitize(fields) as Record<string, unknown>;
    // time, level and event come last so a field with the same name cannot overwrite them. `event` is a constant
    // chosen in the code (never request data), so it is not scrubbed: a long name would otherwise look like a token.
    sink(JSON.stringify({ ...safe, time: now().toISOString(), level: name, event }));
  };

  return {
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

/** A logger that drops everything. For tests that do not look at the log. */
export const silentLogger: Logger = createLogger({ level: "silent" });
