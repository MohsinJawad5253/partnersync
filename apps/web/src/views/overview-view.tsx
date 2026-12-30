"use client";
// `/overview`: where a person lands after choosing an organisation (P1-12 part 2). Shows the organisation and the role the
// API reported (`GET /v1/organization`), and links to the pages that role may use (a courtesy: the API decides).
import Link from "next/link";
import { useAppContext } from "../components/app-shell";
import { FailureState, LoadingState } from "../components/states";
import { PageHeading } from "../components/ui";
import { roleLabel } from "../lib/labels";
import { visiblePages } from "../lib/permissions-ui";

const DESCRIPTIONS: Readonly<Record<string, string>> = {
  members: "See the people in this organisation, change roles, remove people, create reset links.",
  invitations: "Invite people by email address and role, and revoke invitations.",
  "audit-log": "See who changed what, newest first.",
};

export function OverviewView() {
  const { organization } = useAppContext();
  const data = organization.data;
  const pages = visiblePages(data?.role).filter((page) => page.id !== "overview");
  return (
    <section aria-labelledby="overview-heading" className="page">
      <PageHeading id="overview-heading">Overview</PageHeading>
      {organization.phase === "loading" ? <LoadingState what="the organisation" /> : null}
      {organization.phase === "failed" && organization.failure !== null ? (
        <FailureState failure={organization.failure} onRetry={organization.reload} />
      ) : null}
      {data !== undefined && organization.phase === "ready" ? (
        <>
          <dl className="record-fields">
            <div>
              <dt>Organisation</dt>
              <dd>{data.organization.name}</dd>
            </div>
            <div>
              <dt>Your role</dt>
              <dd>{roleLabel(data.role)}</dd>
            </div>
          </dl>
          {pages.length > 0 ? (
            <ul className="record-list">
              {pages.map((page) => (
                <li key={page.id} className="record">
                  <h2 className="record-title">
                    <Link href={page.href}>{page.label}</Link>
                  </h2>
                  <p className="muted">{DESCRIPTIONS[page.id] ?? ""}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p>
              There is nothing else for your role to do here yet. Pages for agreements, payments and
              reports arrive in later phases.
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}
