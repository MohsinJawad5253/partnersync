"use client";
// Accept an invitation (P1-12). The link is `/invite#<token>`. The token is read from the fragment, removed from the
// address bar and held in memory only. The page shows what the invitation grants (organisation, role, masked email) and,
// for a signed-in person, accepts it. A person who is not signed in is sent to sign in or sign up WITH the token kept in
// memory and comes back here. Every answer of the API's accept route has its own sentence; none repeats server text.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AcceptInvitationResponse } from "@partnersync/contracts";
import { Notice, PageHeading } from "../../../components/ui";
import { api, isAbort, isApiError } from "../../../lib/api";
import { acceptFailure } from "../../../lib/invite-messages";
import { formatDateTime, roleLabel } from "../../../lib/labels";
import { genericErrorMessage } from "../../../lib/messages";
import { takeAutoAccept } from "../../../lib/pending-invitation";
import { useAbortScope } from "../../../lib/use-abort-scope";
import { useInvitationPreview } from "../../../lib/use-invitation-preview";
import { useInvitationToken } from "../../../lib/use-invitation-token";

type SessionState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "signed-in"; name: string }
  | { status: "error"; message: string };

type Outcome =
  | { kind: "none" }
  | { kind: "accepted"; result: AcceptInvitationResponse; organizationName: string | null }
  | { kind: "refused"; message: string; terminal: boolean };

export default function InvitePage() {
  const router = useRouter();
  const sessionScope = useAbortScope();
  const acceptScope = useAbortScope();
  const invitation = useInvitationToken();
  const { state: preview, retry: retryPreview } = useInvitationPreview(invitation.token);
  const [session, setSession] = useState<SessionState>({ status: "loading" });
  const [outcome, setOutcome] = useState<Outcome>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const autoAccept = useRef<boolean | null>(null);
  const organizationName = preview.status === "ready" ? preview.preview.organizationName : null;

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const current = await api.getSession({ signal: sessionScope() });
        if (!live) return;
        setSession(
          current === null
            ? { status: "signed-out" }
            : { status: "signed-in", name: current.user.name },
        );
      } catch (error) {
        if (!live || isAbort(error)) return;
        setSession({ status: "error", message: genericErrorMessage(error) });
      }
    })();
    return () => {
      live = false;
    };
  }, [sessionScope]);

  const { token, forget } = invitation;
  const accept = useCallback(async () => {
    if (busy || token === null) return;
    setBusy(true);
    setOutcome({ kind: "none" });
    try {
      const result = await api.acceptInvitation(token, { signal: acceptScope() });
      setOutcome({ kind: "accepted", result, organizationName });
      forget();
    } catch (error) {
      if (isAbort(error)) return;
      if (isApiError(error) && error.status === 401) {
        setSession({ status: "signed-out" });
      } else {
        const failure = acceptFailure(error);
        setOutcome({ kind: "refused", ...failure });
        if (failure.terminal) forget();
      }
    } finally {
      setBusy(false);
    }
  }, [busy, token, forget, acceptScope, organizationName]);

  // Right after sign-up the person has not clicked anything yet: accept once, when everything is known.
  useEffect(() => {
    if (session.status !== "signed-in" || preview.status !== "ready") return;
    const timer = setTimeout(() => {
      // Read the flag once and keep the answer, so React's second run of this effect in development cannot lose it.
      autoAccept.current ??= takeAutoAccept();
      if (autoAccept.current) {
        autoAccept.current = false;
        void accept();
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [session.status, preview.status, accept]);

  async function signOutAndStay() {
    try {
      await api.signOut({ signal: sessionScope() });
      setSession({ status: "signed-out" });
      setOutcome({ kind: "none" });
    } catch (error) {
      if (isAbort(error)) return;
      setOutcome({ kind: "refused", message: genericErrorMessage(error), terminal: false });
    }
  }

  function goTo(path: "/sign-in" | "/sign-up") {
    invitation.handOff();
    router.push(path);
  }

  const heading = <PageHeading id="invite-heading">Invitation</PageHeading>;

  let body;
  if (outcome.kind === "accepted") {
    body = (
      <>
        <Notice
          kind="success"
          message={`You joined ${outcome.organizationName ?? "the organisation"} as ${roleLabel(outcome.result.role)}.`}
          focusOnAppear
        />
        <p>
          <Link className="button primary" href="/orgs">
            Continue
          </Link>
        </p>
      </>
    );
  } else if (!invitation.ready) {
    body = <p role="status">Checking your invitation…</p>;
  } else if (invitation.token === null) {
    body = (
      <>
        <Notice
          kind="error"
          message={
            outcome.kind === "refused"
              ? outcome.message
              : "This page needs an invitation link. Open the link you were sent, or ask an Admin for a new one."
          }
        />
        <p>
          <Link href="/orgs">Go to your organisations</Link>
        </p>
      </>
    );
  } else if (preview.status === "loading" || preview.status === "idle") {
    body = <p role="status">Checking your invitation…</p>;
  } else if (preview.status === "invalid") {
    body = (
      <>
        <Notice
          kind="error"
          message="This invitation is not valid. It may have expired, been withdrawn or already been used."
        />
        <p>Ask an Admin for a new invitation link.</p>
      </>
    );
  } else if (preview.status === "error") {
    body = (
      <>
        <Notice kind="error" message={preview.message} />
        <button type="button" className="button" onClick={retryPreview}>
          Try again
        </button>
      </>
    );
  } else {
    const p = preview.preview;
    body = (
      <>
        <p className="summary">
          You are invited to <strong>{p.organizationName}</strong> as{" "}
          <strong>{roleLabel(p.role)}</strong>. The invitation is for{" "}
          <strong>{p.maskedEmail}</strong> and is valid until {formatDateTime(p.expiresAt)}.
        </p>
        <Notice kind="error" message={outcome.kind === "refused" ? outcome.message : null}>
          {outcome.kind === "refused" && !outcome.terminal ? (
            <p>
              <button type="button" className="button" onClick={() => void signOutAndStay()}>
                Sign out
              </button>
            </p>
          ) : null}
        </Notice>
        {session.status === "loading" ? (
          <p role="status">Checking whether you are signed in…</p>
        ) : session.status === "error" ? (
          <>
            <Notice kind="error" message={session.message} />
            <button type="button" className="button" onClick={() => router.refresh()}>
              Try again
            </button>
          </>
        ) : session.status === "signed-in" ? (
          outcome.kind === "refused" && outcome.terminal ? null : (
            <>
              <p>You are signed in as {session.name}.</p>
              <button
                type="button"
                className="button primary"
                aria-disabled={busy}
                onClick={() => void accept()}
              >
                {busy ? "Accepting…" : "Accept invitation"}
              </button>
            </>
          )
        ) : (
          <>
            <p>Sign in or create an account to accept this invitation.</p>
            <div className="actions">
              <button type="button" className="button primary" onClick={() => goTo("/sign-up")}>
                Create an account
              </button>
              <button type="button" className="button" onClick={() => goTo("/sign-in")}>
                Sign in
              </button>
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <section aria-labelledby="invite-heading" className="card">
      {heading}
      {body}
    </section>
  );
}
