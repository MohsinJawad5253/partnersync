"use client";
// `/members` (P1-12 part 2): the people of the organisation (`GET /v1/members`, Admin only). Admins change a role
// (`PATCH /v1/members/:userId`), remove a person (`DELETE /v1/members/:userId`) and create a password reset link
// (`POST /v1/members/:userId/reset-links`), each after a confirmation. The buttons are shown by `can()` as a courtesy; the
// API decides, and every refusal (403, 404, 409 last_admin, 409 reset_not_allowed, 429) is shown in plain words
// (lib/failure-messages.ts). A reset link is shown ONCE in a panel with a copy button and is held in memory only.
import { useEffect, useId, useState } from "react";
import { ROLE_NAMES, type RoleName } from "@partnersync/contracts";
import { useAppContext, useRefreshRoleOnRefusal } from "../components/app-shell";
import { ConfirmDialog } from "../components/confirm-dialog";
import { CopyOncePanel } from "../components/copy-once-panel";
import { useAnnounce } from "../components/live-region";
import { EmptyState, FailureState, LoadingState } from "../components/states";
import { Notice, PageHeading } from "../components/ui";
import { describeActionFailure, type ActionKind } from "../lib/failure-messages";
import { formatDateTime, roleLabel } from "../lib/labels";
import { buildLink } from "../lib/links";
import type { OrgApi } from "../lib/org-api";
import type { OrgRequestContext } from "../lib/org-store";
import { canChangeRole, canCreateResetLink, canRemoveMember } from "../lib/permissions-ui";
import { fetchMe, getOrgStore, useOrgData, useOrgResource, useUserResource } from "../lib/use-org";

type Member = { userId: string; name: string; email: string; role: RoleName; joinedAt: string };

type Dialog =
  | { kind: "role"; member: Member; role: RoleName }
  | { kind: "remove"; member: Member }
  | { kind: "reset"; member: Member };

type Outcome = { kind: "success" | "error"; message: string };

const fetchMembers = async ({ api }: OrgRequestContext) => (await api.listMembers()).members;

export function MembersView() {
  const store = getOrgStore();
  const announce = useAnnounce();
  const { organization, webOrigin } = useAppContext();
  const members = useOrgResource("members", fetchMembers);
  const me = useUserResource("me", fetchMe);
  const shown = useOrgData("link");
  useRefreshRoleOnRefusal(members.failure?.kind);

  const role = organization.data?.role;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [choices, setChoices] = useState<Record<string, RoleName>>({});

  // Leaving the page hides a link that was just shown.
  useEffect(() => () => store.clearOrgData("link"), [store]);

  function closeDialog() {
    setDialog(null);
    setDialogError(null);
    setBusy(false);
  }

  /** Runs one change through the store (so a switch of organisation drops its answer) and handles every refusal. */
  async function perform<T>(
    action: ActionKind,
    call: (api: OrgApi) => Promise<T>,
    onDone: (value: T, generation: number) => void,
  ) {
    if (busy) return;
    setBusy(true);
    setDialogError(null);
    try {
      const result = await store.request(({ api }) => call(api));
      if (result.stale) return;
      onDone(result.value, result.generation);
    } catch (error) {
      const failure = describeActionFailure(error, action);
      if (failure.refresh) {
        // What the page shows is out of date: say so on the page, close the dialog, and load the list again.
        closeDialog();
        setOutcome({ kind: "error", message: failure.message });
        members.reload();
        if (failure.refreshRole) organization.reload();
      } else {
        setDialogError(failure.message);
        setBusy(false);
      }
    }
  }

  function confirm() {
    if (dialog === null) return;
    const { member } = dialog;
    if (dialog.kind === "role") {
      const target = dialog.role;
      void perform(
        "change-role",
        (api) => api.changeRole(member.userId, target),
        () => {
          closeDialog();
          const text = `${member.name} is now ${roleLabel(target)}.`;
          setOutcome({ kind: "success", message: text });
          announce(text);
          members.reload();
        },
      );
    } else if (dialog.kind === "remove") {
      void perform(
        "remove-member",
        (api) => api.removeMember(member.userId),
        () => {
          closeDialog();
          const text = `${member.name} was removed from this organisation.`;
          setOutcome({ kind: "success", message: text });
          announce(text);
          members.reload();
        },
      );
    } else {
      void perform(
        "create-reset-link",
        (api) => api.createResetLink(member.userId),
        (created, generation) => {
          const link = buildLink(webOrigin, "reset", created.token);
          closeDialog();
          if (link === null) {
            setOutcome({
              kind: "error",
              message: "The server answered in a way this page cannot use. Try again.",
            });
            return;
          }
          store.setOrgData(
            "link",
            { kind: "reset", link, expiresAt: created.expiresAt, subject: member.name },
            generation,
          );
          setOutcome(null);
          announce(
            `A password reset link for ${member.name} is shown below. It is shown only once.`,
          );
        },
      );
    }
  }

  const list = members.data ?? [];
  const myId = me.data?.id;
  return (
    <section aria-labelledby="members-heading" className="page">
      <PageHeading id="members-heading">Members</PageHeading>
      {shown?.kind === "reset" ? (
        <CopyOncePanel shown={shown} onClose={() => store.clearOrgData("link")} />
      ) : null}
      <Notice
        kind={outcome?.kind ?? "success"}
        message={outcome?.message ?? null}
        focusOnAppear={outcome?.kind === "error"}
      />
      {members.phase === "loading" ? <LoadingState what="members" /> : null}
      {members.phase === "failed" && members.failure !== null ? (
        <FailureState failure={members.failure} onRetry={members.reload} />
      ) : null}
      {members.phase === "ready" && list.length === 0 ? (
        <EmptyState title="There are no members to show." />
      ) : null}
      {members.phase === "ready" && list.length > 0 ? (
        <>
          <p className="muted">
            {list.length} {list.length === 1 ? "member" : "members"}.
          </p>
          <ul className="record-list" aria-label="Members">
            {list.map((member) => (
              <MemberRow
                key={member.userId}
                member={member}
                isMe={member.userId === myId}
                choice={choices[member.userId] ?? member.role}
                onChoice={(next) =>
                  setChoices((current) => ({ ...current, [member.userId]: next }))
                }
                showRole={canChangeRole(role)}
                showRemove={canRemoveMember(role)}
                showReset={canCreateResetLink(role)}
                onChangeRole={() =>
                  setDialog({
                    kind: "role",
                    member,
                    role: choices[member.userId] ?? member.role,
                  })
                }
                onRemove={() => setDialog({ kind: "remove", member })}
                onReset={() => setDialog({ kind: "reset", member })}
              />
            ))}
          </ul>
        </>
      ) : null}
      {dialog !== null ? (
        <ConfirmDialog
          title={dialogTitle(dialog)}
          confirmLabel={dialogConfirmLabel(dialog)}
          danger={dialog.kind === "remove"}
          busy={busy}
          error={dialogError}
          onConfirm={confirm}
          onCancel={closeDialog}
        >
          <DialogText dialog={dialog} isMe={dialog.member.userId === myId} />
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

function MemberRow({
  member,
  isMe,
  choice,
  onChoice,
  showRole,
  showRemove,
  showReset,
  onChangeRole,
  onRemove,
  onReset,
}: {
  member: Member;
  isMe: boolean;
  choice: RoleName;
  onChoice: (role: RoleName) => void;
  showRole: boolean;
  showRemove: boolean;
  showReset: boolean;
  onChangeRole: () => void;
  onRemove: () => void;
  onReset: () => void;
}) {
  const selectId = useId();
  return (
    <li className="record">
      <h2 className="record-title">
        {member.name}
        {isMe ? <span className="badge">You</span> : null}
      </h2>
      <dl className="record-fields">
        <div>
          <dt>Email</dt>
          <dd>{member.email}</dd>
        </div>
        <div>
          <dt>Role</dt>
          <dd>{roleLabel(member.role)}</dd>
        </div>
        <div>
          <dt>Joined</dt>
          <dd>
            <time dateTime={member.joinedAt} title={member.joinedAt}>
              {formatDateTime(member.joinedAt)}
            </time>
          </dd>
        </div>
      </dl>
      {showRole || showRemove || showReset ? (
        <div className="record-actions">
          {showRole ? (
            <div className="inline-field">
              <label htmlFor={selectId}>New role for {member.name}</label>
              <select
                id={selectId}
                className="select"
                value={choice}
                onChange={(event) => onChoice(event.target.value as RoleName)}
              >
                {ROLE_NAMES.map((name) => (
                  <option key={name} value={name}>
                    {roleLabel(name)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="button"
                aria-label={`Change role for ${member.name}`}
                disabled={choice === member.role}
                onClick={onChangeRole}
              >
                Change role
              </button>
            </div>
          ) : null}
          {showReset ? (
            <button
              type="button"
              className="button"
              aria-label={`Create reset link for ${member.name}`}
              onClick={onReset}
            >
              Create reset link
            </button>
          ) : null}
          {showRemove ? (
            <button
              type="button"
              className="button danger-outline"
              aria-label={`Remove ${member.name}`}
              onClick={onRemove}
            >
              Remove
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function dialogTitle(dialog: Dialog): string {
  switch (dialog.kind) {
    case "role":
      return `Change role of ${dialog.member.name}?`;
    case "remove":
      return `Remove ${dialog.member.name}?`;
    case "reset":
      return `Create a reset link for ${dialog.member.name}?`;
  }
}

function dialogConfirmLabel(dialog: Dialog): string {
  switch (dialog.kind) {
    case "role":
      return "Change role";
    case "remove":
      return "Remove from organisation";
    case "reset":
      return "Create link";
  }
}

function DialogText({ dialog, isMe }: { dialog: Dialog; isMe: boolean }) {
  switch (dialog.kind) {
    case "role":
      return (
        <>
          <p>
            {dialog.member.name} will change from {roleLabel(dialog.member.role)} to{" "}
            {roleLabel(dialog.role)}. It takes effect at once.
          </p>
          {isMe && dialog.role !== "admin" ? (
            <p>
              <strong>This is your own account.</strong> You will lose Admin access to members,
              invitations and the audit log of this organisation.
            </p>
          ) : null}
        </>
      );
    case "remove":
      return (
        <>
          <p>
            {dialog.member.name} will lose access to this organisation at once. Their open reset
            links are cancelled.
          </p>
          {isMe ? (
            <p>
              <strong>This is your own account.</strong> You will leave this organisation.
            </p>
          ) : null}
        </>
      );
    case "reset":
      return (
        <>
          <p>
            Anyone who has the link can set a new password for {dialog.member.name}, so give it only
            to them. A link made earlier for this person stops working. The new link is shown once.
          </p>
        </>
      );
  }
}
