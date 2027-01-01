// The sentence for each way POST /v1/invitations/accept can fail (apps/api/README.md, "Invitations" and its status table).
// Fixed text: nothing from the server's message is repeated. `terminal` means asking again cannot succeed, so the page
// forgets the token and stops offering the button.
import { isApiError } from "./api";
import { genericErrorMessage, retryText } from "./messages";

export interface AcceptFailure {
  message: string;
  terminal: boolean;
}

export function acceptFailure(error: unknown): AcceptFailure {
  if (!isApiError(error)) return { message: genericErrorMessage(error), terminal: false };
  switch (error.code) {
    case "invitation_email_mismatch": // 403
      return {
        message:
          "This invitation was sent to a different email address than the one on your account. Sign out and use an account with the invited email address.",
        terminal: false,
      };
    case "already_member": // 409
      return { message: "You are already a member of this organisation.", terminal: true };
    case "invitation_used": // 409
      return { message: "This invitation has already been used.", terminal: true };
    case "invitation_expired": // 410
      return {
        message: "This invitation has expired. Ask an Admin for a new one.",
        terminal: true,
      };
    case "invitation_revoked": // 410
      return {
        message: "This invitation was withdrawn. Ask an Admin for a new one.",
        terminal: true,
      };
    case "not_found": // 404
      return {
        message:
          "This invitation is not valid. It may have expired, been withdrawn or already been used.",
        terminal: true,
      };
    case "rate_limited": // 429
      return { message: retryText(error.retryAfter), terminal: false };
    default:
      return { message: genericErrorMessage(error), terminal: false };
  }
}
