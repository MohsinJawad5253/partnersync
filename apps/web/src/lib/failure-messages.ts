// What to tell a person when a call of the organisation pages fails (P1-12 part 2). Fixed sentences: nothing the server
// wrote is repeated, so an error can never show a token, an address or a value. One mapping for loading a page
// (`describeLoadFailure`) and one for the buttons on it (`describeActionFailure`).
//
// 401 never gets here: the store ends the session and the app goes to the sign-in page. 404 on a LOAD means the person is
// not a member of the organisation (the API gives one answer for "no such organisation" and "not yours"): the page shows
// the organisation picker. 404 on an ACTION means the thing is gone (a removed member, an invitation that no longer
// exists): the list is refreshed.
import { isApiError } from "./api";
import { errorKind, genericErrorMessage, retryText } from "./messages";

export type LoadFailure =
  | { kind: "network"; message: string }
  | { kind: "forbidden"; message: string }
  | { kind: "not-found"; message: string }
  | { kind: "rate-limited"; message: string; retryAfter: number | null }
  | { kind: "error"; message: string };

export function describeLoadFailure(error: unknown): LoadFailure {
  switch (errorKind(error)) {
    case "network":
      return {
        kind: "network",
        message: "The server could not be reached. Check your connection and try again.",
      };
    case "forbidden":
      return {
        kind: "forbidden",
        message: "You do not have permission to see this. Ask an Admin of this organisation.",
      };
    case "not_found":
      return {
        kind: "not-found",
        message: "This organisation was not found, or you are not a member of it.",
      };
    case "rate_limited":
      return {
        kind: "rate-limited",
        message: retryText(isApiError(error) ? error.retryAfter : null),
        retryAfter: isApiError(error) ? error.retryAfter : null,
      };
    default:
      return { kind: "error", message: genericErrorMessage(error) };
  }
}

export type ActionKind =
  "change-role" | "remove-member" | "create-reset-link" | "create-invitation" | "revoke-invitation";

export interface ActionFailure {
  message: string;
  /** Reload the list on the page: what it shows is out of date. */
  refresh: boolean;
  /** The role shown may be out of date too: ask the API for it again. */
  refreshRole: boolean;
}

export function describeActionFailure(error: unknown, action: ActionKind): ActionFailure {
  const plain = (message: string, refresh = false, refreshRole = false): ActionFailure => ({
    message,
    refresh,
    refreshRole,
  });
  if (isApiError(error)) {
    // The codes the API gives to these routes (apps/api/README.md).
    if (error.code === "last_admin") {
      return plain(
        "This would leave the organisation without an Admin. Make another person an Admin first, then try again.",
      );
    }
    if (error.code === "reset_not_allowed") {
      // One fixed sentence for every reason: the API does not say why, and neither do we.
      return plain("A reset link cannot be created for this person.");
    }
    if (error.code === "invitation_not_pending") {
      return plain(
        "This invitation can no longer be revoked. It may already have been accepted or revoked. The list has been refreshed.",
        true,
      );
    }
  }
  switch (errorKind(error)) {
    case "forbidden":
      return plain(
        "You do not have permission to do this. Your role may have changed. The page has been refreshed.",
        true,
        true,
      );
    case "not_found":
      return plain(
        action === "revoke-invitation"
          ? "This invitation no longer exists. The list has been refreshed."
          : action === "create-invitation"
            ? "This organisation was not found, or you are not a member of it. The page has been refreshed."
            : "This person is no longer a member of this organisation. The list has been refreshed.",
        true,
      );
    case "validation":
      return plain(
        action === "create-invitation"
          ? "The server did not accept this email address or role. Check them and try again."
          : "The server did not accept this request. Reload the page and try again.",
      );
    case "rate_limited":
      return plain(retryText(isApiError(error) ? error.retryAfter : null));
    default:
      return plain(genericErrorMessage(error));
  }
}
