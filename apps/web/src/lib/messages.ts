// The sentence a person sees for a failed call (P1-12). Fixed text: nothing from the answer's body is repeated, so an
// error can never show a token, an address or a value the server put in a message.
import { isApiError, NETWORK_ERROR_CODE } from "./api";

export type ErrorKind =
  | "network"
  | "rate_limited"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "validation"
  | "server"
  | "other";

export function errorKind(error: unknown): ErrorKind {
  if (!isApiError(error)) return "other";
  if (error.code === NETWORK_ERROR_CODE || error.status === 0) return "network";
  switch (error.status) {
    case 429:
      return "rate_limited";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 400:
    case 413:
    case 422:
      return "validation";
    case 409:
    case 410:
      return "conflict";
    default:
      return error.status >= 500 ? "server" : "other";
  }
}

/** "Try again in 30 seconds" from Retry-After, or a plain sentence when the server gave no number. */
export function retryText(seconds: number | null): string {
  if (seconds === null) return "Too many attempts. Wait a little and try again.";
  if (seconds <= 1) return "Too many attempts. Try again in 1 second.";
  if (seconds < 120) return `Too many attempts. Try again in ${seconds} seconds.`;
  return `Too many attempts. Try again in ${Math.ceil(seconds / 60)} minutes.`;
}

/** What to say when a page has nothing more specific. */
export function genericErrorMessage(error: unknown): string {
  switch (errorKind(error)) {
    case "network":
      return "The server could not be reached. Check your connection and try again.";
    case "rate_limited":
      return retryText(isApiError(error) ? error.retryAfter : null);
    case "unauthenticated":
      return "You are not signed in, or your session has ended. Sign in again.";
    case "forbidden":
      return "You do not have permission to do this.";
    case "not_found":
      return "This could not be found, or you do not have access to it.";
    case "server":
      return "Something went wrong on the server. Try again in a moment.";
    case "validation":
      return "The server did not accept this request. Check what you entered and try again.";
    case "conflict":
      return "This cannot be done in the current state. Reload and try again.";
    case "other":
      return "Something went wrong. Try again.";
  }
}
