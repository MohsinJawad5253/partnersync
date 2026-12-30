// `Set-Cookie` from the API on its way to the browser (P1-12).
//
// The API sets the Better Auth session cookie: HttpOnly, SameSite=Lax, Secure in production, no Domain. The browser talks
// to the web origin only, so the cookie is stored for THAT host. The proxy passes the cookie through, but never lets an
// upstream line widen or weaken it:
//   - Domain is removed (the cookie stays host-only: no subdomain gets it);
//   - HttpOnly is added if missing;
//   - SameSite is forced to Lax unless it is Strict (None is never allowed);
//   - Secure is added in production (and the cookie name prefixes `__Secure-` and `__Host-` keep their rules);
//   - a line that is not `name=value; attributes` with a plain name is dropped.
// Max-Age, Expires and Path are kept as sent (Path is forced to `/` when missing).

const TOKEN_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

export interface CookieOptions {
  production: boolean;
}

export function normaliseSetCookie(line: string, options: CookieOptions): string | null {
  if (/[\r\n\0]/.test(line) || line.length > 4096) return null;
  const parts = line.split(";").map((p) => p.trim());
  const pair = parts.shift() ?? "";
  const eq = pair.indexOf("=");
  if (eq < 1) return null;
  const name = pair.slice(0, eq);
  if (!TOKEN_NAME.test(name)) return null;

  let sameSite = "Lax";
  let hasPath = false;
  const kept: string[] = [];
  for (const attribute of parts) {
    if (attribute === "") continue;
    const [rawKey = "", ...rest] = attribute.split("=");
    const key = rawKey.trim().toLowerCase();
    const value = rest.join("=").trim();
    switch (key) {
      case "domain":
      case "httponly":
      case "secure":
      case "partitioned":
        break; // removed here, added back below where we want them
      case "samesite":
        sameSite = value.toLowerCase() === "strict" ? "Strict" : "Lax";
        break;
      case "path":
        hasPath = true;
        kept.push(value === "" ? "Path=/" : `Path=${value}`);
        break;
      case "max-age":
      case "expires":
        kept.push(`${rawKey.trim()}=${value}`);
        break;
      default:
        break; // an attribute we do not know is not passed on
    }
  }
  const out = [pair, ...kept];
  if (!hasPath) out.push("Path=/");
  out.push("HttpOnly", `SameSite=${sameSite}`);
  if (options.production || name.startsWith("__Secure-") || name.startsWith("__Host-")) {
    out.push("Secure");
  }
  return out.join("; ");
}

/** Every acceptable line, normalised. Dropped lines are only counted by the caller (never logged by value). */
export function normaliseSetCookies(lines: readonly string[], options: CookieOptions): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const normalised = normaliseSetCookie(line, options);
    if (normalised !== null) out.push(normalised);
  }
  return out;
}
