"use client";
// `/invitations` (P1-12 part 2): the invitations of the organisation (`GET /v1/invitations`, Admin only, newest first,
// "Load more" with the opaque cursor). Admins create one (`POST /v1/invitations`: email and role). The answer holds the
// token ONCE: the page builds `<WEB_ORIGIN>/invite#<token>` (fragment, never a query) and shows it in a panel with a copy
// button; it lives in memory only and is dropped when the panel is closed, the page is left, the organisation changes or
// after a timeout. Admins revoke a pending invitation after a confirmation (`POST /v1/invitations/:id/revoke`).
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ROLE_NAMES, type Invitation, type RoleName } from "@partnersync/contracts";
import { useAppContext, useRefreshRoleOnRefusal } from "../components/app-shell";
import { ConfirmDialog } from "../components/confirm-dialog";
import { CopyOncePanel } from "../components/copy-once-panel";
import { useAnnounce } from "../components/live-region";
import { EmptyState, FailureState, LoadingState } from "../components/states";
import { Field, Notice, PageHeading, SubmitButton } from "../components/ui";
import { describeActionFailure, describeLoadFailure } from "../lib/failure-messages";
import { formatDateTime, invitationStatusLabel, roleLabel } from "../lib/labels";
import { buildLink } from "../lib/links";
import type { OrgRequestContext } from "../lib/org-store";
import { canInvite, canRevokeInvitation } from "../lib/permissions-ui";
import { getOrgStore, useOrgData, useOrgResource } from "../lib/use-org";
import { fieldMessage, validateEmail, type FieldError } from "../lib/validation";

const fetchInvitations = async ({ api }: OrgRequestContext) => {
  const page = await api.listInvitations();
  return { items: page.invitations, nextCursor: page.nextCursor };
};

export function InvitationsView() {
  const store = getOrgStore();
  const announce = useAnnounce();
  const { organization, webOrigin } = useAppContext();
  const invitations = useOrgResource("invitations", fetchInvitations);
  const shown = useOrgData("link");
  useRefreshRoleOnRefusal(invitations.failure?.kind);

  const role = organization.data?.role;
  const emailRef = useRef<HTMLInputElement>(null);
  const roleId = useId();
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<RoleName>("viewer");
  const [emailError, setEmailError] = useState<FieldError | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ kind: "success" | "error"; message: string } | null>(
    null,
  );

  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // Leaving the page hides a link that was just shown.
  useEffect(() => () => store.clearOrgData("link"), [store]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;
    const problem = validateEmail(email);
    setEmailError(problem);
    setFormError(null);
    if (problem !== null) {
      emailRef.current?.focus();
      return;
    }
    setCreating(true);
    try {
      const result = await store.request(({ api }) =>
        api.createInvitation({ email: email.trim(), role: inviteRole }),
      );
      if (result.stale) return;
      const created = result.value;
      const link = buildLink(webOrigin, "invite", created.token);
      if (link === null) {
        setFormError("The server answered in a way this page cannot use. Try again.");
        setCreating(false);
        return;
      }
      store.setOrgData(
        "link",
        {
          kind: "invitation",
          link,
          expiresAt: created.expiresAt,
          subject: `${roleLabel(created.role)}, ${email.trim().toLowerCase()}`,
        },
        result.generation,
      );
      setEmail("");
      setOutcome(null);
      setCreating(false);
      announce("The invitation was created. Its link is shown below, once.");
      invitations.reload();
    } catch (error) {
      const failure = describeActionFailure(error, "create-invitation");
      setFormError(failure.message);
      setCreating(false);
      if (failure.refresh) invitations.reload();
      if (failure.refreshRole) organization.reload();
    }
  }

  async function revoke() {
    if (revoking === null || revokeBusy) return;
    const target = revoking;
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      const result = await store.request(({ api }) => api.revokeInvitation(target.id));
      if (result.stale) return;
      setRevoking(null);
      setRevokeBusy(false);
      const text = "The invitation was revoked. Its link no longer works.";
      setOutcome({ kind: "success", message: text });
      announce(text);
      invitations.reload();
    } catch (error) {
      const failure = describeActionFailure(error, "revoke-invitation");
      if (failure.refresh) {
        setRevoking(null);
        setRevokeBusy(false);
        setOutcome({ kind: "error", message: failure.message });
        invitations.reload();
        if (failure.refreshRole) organization.reload();
      } else {
        setRevokeError(failure.message);
        setRevokeBusy(false);
      }
    }
  }

  async function loadMore() {
    const cursor = invitations.data?.nextCursor;
    if (cursor === null || cursor === undefined || moreBusy) return;
    setMoreBusy(true);
    setMoreError(null);
    try {
      const result = await store.request(({ api }) => api.listInvitations({ cursor }), {
        scope: "invitations",
      });
      if (result.stale) return;
      const page = result.value;
      store.updateOrgData("invitations", result.generation, (current) =>
        current === undefined
          ? undefined
          : { items: [...current.items, ...page.invitations], nextCursor: page.nextCursor },
      );
      setMoreBusy(false);
    } catch (error) {
      setMoreError(describeLoadFailure(error).message);
      setMoreBusy(false);
    }
  }

  const items = invitations.data?.items ?? [];
  return (
    <section aria-labelledby="invitations-heading" className="page">
      <PageHeading id="invitations-heading">Invitations</PageHeading>
      {shown?.kind === "invitation" ? (
        <CopyOncePanel shown={shown} onClose={() => store.clearOrgData("link")} />
      ) : null}
      <Notice
        kind={outcome?.kind ?? "success"}
        message={outcome?.message ?? null}
        focusOnAppear={outcome?.kind === "error"}
      />
      {canInvite(role) ? (
        <form
          onSubmit={(event) => void create(event)}
          noValidate
          className="form card"
          aria-labelledby="invite-form-heading"
        >
          <h2 id="invite-form-heading" className="section-title">
            Invite a person
          </h2>
          <Notice kind="error" message={formError} />
          <Field
            label="Email address"
            type="email"
            name="email"
            autoComplete="off"
            inputMode="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            inputRef={emailRef}
            hint="The person must sign up or sign in with this exact address."
            error={emailError !== null ? fieldMessage(emailError) : null}
          />
          <div className="field">
            <label htmlFor={roleId}>Role</label>
            <select
              id={roleId}
              className="select"
              value={inviteRole}
              onChange={(event) => setInviteRole(event.target.value as RoleName)}
            >
              {ROLE_NAMES.map((name) => (
                <option key={name} value={name}>
                  {roleLabel(name)}
                </option>
              ))}
            </select>
          </div>
          <SubmitButton busy={creating} busyText="Creating…">
            Create invitation
          </SubmitButton>
        </form>
      ) : null}

      <h2 className="section-title">All invitations</h2>
      {invitations.phase === "loading" ? <LoadingState what="invitations" /> : null}
      {invitations.phase === "failed" && invitations.failure !== null ? (
        <FailureState failure={invitations.failure} onRetry={invitations.reload} />
      ) : null}
      {invitations.phase === "ready" && items.length === 0 ? (
        <EmptyState title="No invitations yet.">
          <p>Create one above, then send the link to the person yourself.</p>
        </EmptyState>
      ) : null}
      {invitations.phase === "ready" && items.length > 0 ? (
        <ul className="record-list" aria-label="Invitations">
          {items.map((invitation) => (
            <li key={invitation.id} className="record">
              <h3 className="record-title">{invitation.email}</h3>
              <dl className="record-fields">
                <div>
                  <dt>Status</dt>
                  <dd>
                    <span className={`badge status-${invitation.status}`}>
                      {invitationStatusLabel(invitation.status)}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Role</dt>
                  <dd>{roleLabel(invitation.role)}</dd>
                </div>
                <div>
                  <dt>Created</dt>
                  <dd>
                    <time dateTime={invitation.createdAt} title={invitation.createdAt}>
                      {formatDateTime(invitation.createdAt)}
                    </time>
                  </dd>
                </div>
                <div>
                  <dt>Expires</dt>
                  <dd>
                    <time dateTime={invitation.expiresAt} title={invitation.expiresAt}>
                      {formatDateTime(invitation.expiresAt)}
                    </time>
                  </dd>
                </div>
                {invitation.acceptedAt !== null ? (
                  <div>
                    <dt>Accepted</dt>
                    <dd>
                      <time dateTime={invitation.acceptedAt} title={invitation.acceptedAt}>
                        {formatDateTime(invitation.acceptedAt)}
                      </time>
                    </dd>
                  </div>
                ) : null}
                {invitation.revokedAt !== null ? (
                  <div>
                    <dt>Revoked</dt>
                    <dd>
                      <time dateTime={invitation.revokedAt} title={invitation.revokedAt}>
                        {formatDateTime(invitation.revokedAt)}
                      </time>
                    </dd>
                  </div>
                ) : null}
              </dl>
              {invitation.status === "pending" && canRevokeInvitation(role) ? (
                <div className="record-actions">
                  <button
                    type="button"
                    className="button danger-outline"
                    aria-label={`Revoke invitation for ${invitation.email}`}
                    onClick={() => {
                      setRevokeError(null);
                      setRevoking(invitation);
                    }}
                  >
                    Revoke
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {invitations.phase === "ready" && (invitations.data?.nextCursor ?? null) !== null ? (
        <>
          <Notice kind="error" message={moreError} />
          <div className="actions">
            <button
              type="button"
              className="button"
              aria-disabled={moreBusy}
              onClick={() => void loadMore()}
            >
              {moreBusy ? "Loading…" : "Load more"}
            </button>
          </div>
        </>
      ) : null}

      {revoking !== null ? (
        <ConfirmDialog
          title="Revoke this invitation?"
          confirmLabel="Revoke invitation"
          danger
          busy={revokeBusy}
          error={revokeError}
          onConfirm={() => void revoke()}
          onCancel={() => {
            setRevoking(null);
            setRevokeError(null);
            setRevokeBusy(false);
          }}
        >
          <p>
            The link for {revoking.email} stops working at once. If you change your mind you can
            create a new invitation.
          </p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
