"use client";
// `/orgs`: the organisation picker (P1-12 part 2). Lists the person's organisations (`GET /v1/organizations`) and selects
// one. Shown with a clear explanation when the person belongs to none, and after the API said they are not a member of
// the one that was selected. Choosing one clears everything of the previous organisation (lib/org-store.ts `select`).
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { useAppContext } from "../components/app-shell";
import { EmptyState, FailureState, LoadingState } from "../components/states";
import { PageHeading } from "../components/ui";
import { roleLabel } from "../lib/labels";
import { getOrgStore, useOrgState } from "../lib/use-org";

export function OrgsView() {
  const store = getOrgStore();
  const router = useRouter();
  const state = useOrgState();
  const { organizations } = useAppContext();

  // The frame loads the list once and keeps it while the person moves between pages. The picker is where a person decides
  // where to work, so it asks again when it opens (not on the very first load, which the frame has just made): a person
  // who was removed from an organisation must not be offered it as "current".
  const { reload } = organizations;
  const knownBefore = useRef(organizations.phase === "ready");
  useEffect(() => {
    if (knownBefore.current) reload();
  }, [reload]);

  // The list is fresh and the organisation this browser remembers is not in it: forget it and say so (the same thing the
  // API's 404 does on any other page).
  const freshList = organizations.phase === "ready" ? organizations.data : undefined;
  const selected = state.selectedOrgId;
  useEffect(() => {
    if (freshList !== undefined && selected !== null && !freshList.some((o) => o.id === selected)) {
      store.leaveOrganisation();
    }
  }, [freshList, selected, store]);

  function open(id: string) {
    store.select(id);
    router.push("/overview");
  }

  return (
    <section aria-labelledby="orgs-heading" className="page">
      <PageHeading id="orgs-heading">Your organisations</PageHeading>
      {organizations.phase === "loading" ? <LoadingState what="your organisations" /> : null}
      {organizations.phase === "failed" && organizations.failure !== null ? (
        <FailureState failure={organizations.failure} onRetry={organizations.reload} />
      ) : null}
      {organizations.phase === "ready" && organizations.data?.length === 0 ? (
        <EmptyState title="You are not a member of any organisation yet.">
          <p>
            To join one, ask an Admin of that organisation for an invitation link, and open it in
            this browser.
          </p>
        </EmptyState>
      ) : null}
      {organizations.phase === "ready" && (organizations.data?.length ?? 0) > 0 ? (
        <>
          <p>Choose the organisation to work in.</p>
          <ul className="record-list">
            {organizations.data?.map((organization) => (
              <li key={organization.id} className="record">
                <h2 className="record-title">{organization.name}</h2>
                <p className="muted">
                  Your role: {roleLabel(organization.role)}
                  {organization.id === state.selectedOrgId ? " · current" : ""}
                </p>
                <div className="actions">
                  <button
                    type="button"
                    className="button primary"
                    aria-label={`Open ${organization.name}`}
                    onClick={() => open(organization.id)}
                  >
                    Open
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
