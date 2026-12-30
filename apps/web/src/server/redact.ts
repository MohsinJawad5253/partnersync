// Scrubbing for the web server's log lines (P1-12). The same idea as apps/api/src/logger.ts, copied on purpose: the web
// app must not import the API application. Two layers:
//   1. By key: a field whose name looks sensitive is replaced by "[redacted]" whatever its value is.
//   2. By content: every string is scrubbed for email-like text, "Bearer ..." values, credentials inside URLs and long
//      token-like runs of characters (24 or more of A-Z a-z 0-9 _ -). UUIDs are kept: they are ids.
// The proxy never passes a body, a cookie, a header value, a query string or a raw path to the logger at all; this is
// the second line of defence if someone adds a field later.

export const REDACTED = "[redacted]";

const SENSITIVE_KEY =
  /authorization|cookie|token|password|passwd|secret|e-?mail|api[-_]?key|session|signature|database[-_]?url|connection|credential|otp|x-ps-|client-?ip|address/i;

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

const MAX_DEPTH = 5;

export function sanitize(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    // Name only: the message of a network error can hold a host name or an address.
    return { name: value.name };
  }
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : sanitize(item, depth + 1);
    }
    return out;
  }
  return `[${typeof value}]`;
}
