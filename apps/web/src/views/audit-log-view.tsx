"use client";
// `/audit-log` (P1-12 part 2): `GET /v1/audit-log` (Admin only), newest first, "Load more" with the opaque cursor, filters
// for the action and the type of record taken from the catalogue of @partnersync/contracts. Each entry shows what happened,
// to what kind of record, who did it, and when (the viewer's locale in the text, the UTC time in `<time datetime>` and the
// title). The `before` and `after` records are never printed as they come: only keys on a fixed list, checked against the
// shape of their kind, are shown (lib/audit-display.ts), so unexpected content cannot reach the screen.
import { useId, useMemo, useState } from "react";
import { useRefreshRoleOnRefusal } from "../components/app-shell";
import { EmptyState, FailureState, LoadingState } from "../components/states";
import { Notice, PageHeading } from "../components/ui";
import {
  ACTION_FILTER_OPTIONS,
  actionLabel,
  actorText,
  auditDetails,
  ENTITY_FILTER_OPTIONS,
  entityTypeLabel,
} from "../lib/audit-display";
import { describeLoadFailure } from "../lib/failure-messages";
import { formatDateTime } from "../lib/labels";
import type { OrgRequestContext } from "../lib/org-store";
import { getOrgStore, useOrgResource } from "../lib/use-org";

export function AuditLogView() {
  const store = getOrgStore();
  const actionId = useId();
  const typeId = useId();
  const [action, setAction] = useState("");
  const [entityType, setEntityType] = useState("");
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // A new function for each filter choice: the loader runs again, and a request still running for the old choice is
  // aborted (same scope) and its answer dropped.
  const fetcher = useMemo(
    () =>
      async ({ api }: OrgRequestContext) => {
        const page = await api.listAuditLog({
          ...(action !== "" ? { action } : {}),
          ...(entityType !== "" ? { entityType } : {}),
        });
        return {
          items: page.items,
          nextCursor: page.nextCursor,
          query: {
            action: action === "" ? null : action,
            entityType: entityType === "" ? null : entityType,
          },
        };
      },
    [action, entityType],
  );
  const audit = useOrgResource("audit", fetcher);
  useRefreshRoleOnRefusal(audit.failure?.kind);

  // Data loaded for another filter choice is not shown as the answer to this one.
  const loaded = audit.data;
  const data =
    loaded !== undefined &&
    loaded.query.action === (action === "" ? null : action) &&
    loaded.query.entityType === (entityType === "" ? null : entityType)
      ? loaded
      : undefined;
  const phase = audit.failure !== null ? "failed" : data !== undefined ? "ready" : "loading";

  async function loadMore() {
    const cursor = data?.nextCursor;
    if (cursor === null || cursor === undefined || moreBusy) return;
    setMoreBusy(true);
    setMoreError(null);
    try {
      const result = await store.request(
        ({ api }) =>
          api.listAuditLog({
            cursor,
            ...(action !== "" ? { action } : {}),
            ...(entityType !== "" ? { entityType } : {}),
          }),
        { scope: "audit" },
      );
      if (result.stale) return;
      const page = result.value;
      store.updateOrgData("audit", result.generation, (current) =>
        current === undefined
          ? undefined
          : { ...current, items: [...current.items, ...page.items], nextCursor: page.nextCursor },
      );
      setMoreBusy(false);
    } catch (error) {
      setMoreError(describeLoadFailure(error).message);
      setMoreBusy(false);
    }
  }

  const items = data?.items ?? [];
  const filtered = action !== "" || entityType !== "";
  return (
    <section aria-labelledby="audit-heading" className="page">
      <PageHeading id="audit-heading">Audit log</PageHeading>
      <fieldset className="filters">
        <legend>Filter the log</legend>
        <div className="field">
          <label htmlFor={actionId}>Action</label>
          <select
            id={actionId}
            className="select"
            value={action}
            onChange={(event) => setAction(event.target.value)}
          >
            <option value="">All actions</option>
            {ACTION_FILTER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={typeId}>Type of record</label>
          <select
            id={typeId}
            className="select"
            value={entityType}
            onChange={(event) => setEntityType(event.target.value)}
          >
            <option value="">All types</option>
            {ENTITY_FILTER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </fieldset>

      {phase === "loading" ? <LoadingState what="the audit log" /> : null}
      {phase === "failed" && audit.failure !== null ? (
        <FailureState failure={audit.failure} onRetry={audit.reload} />
      ) : null}
      {phase === "ready" && items.length === 0 ? (
        <EmptyState
          title={filtered ? "No entries match these filters." : "The audit log is empty."}
        />
      ) : null}
      {phase === "ready" && items.length > 0 ? (
        <>
          <p role="status" className="muted">
            Showing {items.length} {items.length === 1 ? "entry" : "entries"}, newest first
            {data?.nextCursor !== null ? ". More are available" : ""}.
          </p>
          <ol className="record-list" aria-label="Audit entries">
            {items.map((entry) => {
              const details = auditDetails(entry);
              return (
                <li key={entry.id} className="record">
                  <h2 className="record-title">{actionLabel(entry.action)}</h2>
                  <dl className="record-fields">
                    <div>
                      <dt>When</dt>
                      <dd>
                        <time dateTime={entry.createdAt} title={entry.createdAt}>
                          {formatDateTime(entry.createdAt)}
                        </time>
                      </dd>
                    </div>
                    <div>
                      <dt>Record</dt>
                      <dd>{entityTypeLabel(entry.entityType)}</dd>
                    </div>
                    <div>
                      <dt>Done by</dt>
                      <dd>
                        <code>{actorText(entry.actorUserId)}</code>
                      </dd>
                    </div>
                    {details.map((detail) => (
                      <div key={`${detail.side}:${detail.label}`}>
                        <dt>
                          {detail.side === "before" ? "Before" : "After"}: {detail.label}
                        </dt>
                        <dd>{detail.text}</dd>
                      </div>
                    ))}
                  </dl>
                </li>
              );
            })}
          </ol>
        </>
      ) : null}
      {phase === "ready" && data?.nextCursor !== null ? (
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
    </section>
  );
}
