// The links an Admin hands to a person (P1-12 part 2): `<origin>/invite#<token>` and `<origin>/reset#<token>`.
//
// The token is in the URL FRAGMENT, never in a path or query: a fragment is not sent to any server, not in a Referer
// header and not in an access log. The origin comes from the server's configuration (`WEB_ORIGIN`, handed to the page by
// the (app) layout), never from the address bar, a header or the request. Nothing here logs or stores anything.
import { INVITATION_TOKEN_MAX_LENGTH, RESET_TOKEN_MAX_LENGTH } from "@partnersync/contracts";

export type LinkKind = "invite" | "reset";

const MAX_LENGTH: Record<LinkKind, number> = {
  invite: INVITATION_TOKEN_MAX_LENGTH,
  reset: RESET_TOKEN_MAX_LENGTH,
};

/** URL-safe base64 plus the dots of a reset token (`<organisation>.<link>.<secret>`). Nothing that needs escaping. */
const TOKEN_CHARS = /^[A-Za-z0-9._-]+$/;

/** Returns the link, or null when the origin or the token is not something a link can safely be built from. */
export function buildLink(origin: string, kind: LinkKind, token: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return null;
  }
  // A bare http(s) origin: no path, query, fragment or credentials, no trailing slash.
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) {
    return null;
  }
  if (token.length === 0 || token.length > MAX_LENGTH[kind] || !TOKEN_CHARS.test(token))
    return null;
  return `${origin}/${kind}#${token}`;
}
