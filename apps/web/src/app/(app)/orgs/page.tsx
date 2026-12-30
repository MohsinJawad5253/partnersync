"use client";
// PLACEHOLDER (P1-12 part 1): lists the organisations of the signed-in person so that sign-in has somewhere to land.
// Part 2 replaces this page with the organisation picker and the organisation pages (members, invitations, audit log),
// the in-memory store keyed by organisation, the switch generation counter and the cross-tab broadcast.
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { OrganizationsResponse } from "@partnersync/contracts";
import { Notice, PageHeading } from "../../../components/ui";
import { SignOutButton } from "../../../components/sign-out-button";
import { api, isAbort, isApiError } from "../../../lib/api";
import { roleLabel } from "../../../lib/labels";
import { genericErrorMessage } from "../../../lib/messages";
import { useAbortScope } from "../../../lib/use-abort-scope";

type State =
  | { status: "loading" }
  | { status: "ready"; data: OrganizationsResponse }
  | { status: "error"; message: string };

export default function OrganizationsPage() {
  const router = useRouter();
  const scope = useAbortScope();
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const data = await api.listOrganizations({ signal: scope() });
        if (live) setState({ status: "ready", data });
      } catch (error) {
        if (!live || isAbort(error)) return;
        if (isApiError(error) && error.status === 401) {
          router.replace("/sign-in");
          return;
        }
        setState({ status: "error", message: genericErrorMessage(error) });
      }
    })();
    return () => {
      live = false;
    };
  }, [attempt, router, scope]);

  return (
    <section aria-labelledby="orgs-heading" className="card">
      <PageHeading id="orgs-heading">Your organisations</PageHeading>
      {state.status === "loading" ? <p role="status">Loading your organisations…</p> : null}
      {state.status === "error" ? (
        <>
          <Notice kind="error" message={state.message} />
          <button
            type="button"
            className="button"
            onClick={() => {
              setState({ status: "loading" });
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </button>
        </>
      ) : null}
      {state.status === "ready" && state.data.organizations.length === 0 ? (
        <>
          <p>You are not a member of any organisation yet.</p>
          <p>Open the invitation link an Admin sent you to join one.</p>
        </>
      ) : null}
      {state.status === "ready" && state.data.organizations.length > 0 ? (
        <ul className="plain-list">
          {state.data.organizations.map((organization) => (
            <li key={organization.id}>
              <strong>{organization.name}</strong>{" "}
              <span className="muted">({roleLabel(organization.role)})</span>
            </li>
          ))}
        </ul>
      ) : null}
      <SignOutButton />
    </section>
  );
}
