// Words for the screen (P1-12). Presentation only: which role may do what is decided by the API.
import type { InvitationStatus, RoleName } from "@partnersync/contracts";

const ROLE_LABELS: Readonly<Record<RoleName, string>> = {
  admin: "Admin",
  program_manager: "Program Manager",
  finance: "Finance",
  viewer: "Viewer",
};

export function roleLabel(role: RoleName): string {
  return ROLE_LABELS[role];
}

const INVITATION_STATUS_LABELS: Readonly<Record<InvitationStatus, string>> = {
  pending: "Pending",
  accepted: "Accepted",
  revoked: "Revoked",
  expired: "Expired",
};

/** The word for an invitation's status, the same four words the API uses. */
export function invitationStatusLabel(status: InvitationStatus): string {
  return INVITATION_STATUS_LABELS[status];
}

/** A UTC ISO timestamp as a readable date and time in the viewer's locale and time zone. */
export function formatDateTime(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown time";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
}
