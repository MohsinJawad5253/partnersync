// Reading the audit log: newest first, keyset pagination on (created_at, id), an opaque cursor (P1-10).
//
// The cursor is base64url of `<created_at>|<id>` where created_at is the stored value with microseconds in UTC
// (JavaScript dates have only milliseconds, which would skip or repeat rows that share a millisecond). It is not
// signed: it holds no secret and no other organisation's data, and it can only choose where in THIS organisation's
// list the next page starts. Both parts are bound as typed parameters (`$n::timestamptz`, `$n::uuid`), the organisation
// filter is a separate parameter and row-level security applies as well, so a forged cursor cannot widen the query. A
// cursor that is not exactly in the canonical shape is refused with 400 before any SQL runs.
import type { AuditLogResponse } from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import { ApiError } from "../errors.js";
import { isRealInstant } from "./instant.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export interface AuditCursor {
  /** `YYYY-MM-DDTHH:MM:SS.ffffffZ`, UTC. */
  createdAt: string;
  id: string;
}

export function encodeCursor(cursor: AuditCursor): string {
  return Buffer.from(`${cursor.createdAt}|${cursor.id}`, "utf8").toString("base64url");
}

const invalidCursor = () => new ApiError("bad_request", "The cursor is not valid");

/** Strict: anything but the exact canonical encoding of a valid (time, id) pair is refused. */
export function decodeCursor(value: string): AuditCursor {
  const text = Buffer.from(value, "base64url").toString("utf8");
  if (Buffer.from(text, "utf8").toString("base64url") !== value) throw invalidCursor();
  const parts = text.split("|");
  const [createdAt, id] = parts;
  if (
    parts.length !== 2 ||
    createdAt === undefined ||
    id === undefined ||
    !STAMP.test(createdAt) ||
    !UUID.test(id) ||
    !isRealInstant(createdAt.slice(0, 23) + "Z")
  ) {
    throw invalidCursor();
  }
  return { createdAt, id };
}

export interface AuditPageOptions {
  limit: number;
  cursor?: string | undefined;
  action?: string | undefined;
  entityType?: string | undefined;
}

// A type alias, not an interface: the database layer wants rows to be index-signature compatible.
type AuditRow = {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  actor_user_id: string | null;
  before: Record<string, string | number | boolean | null> | null;
  after: Record<string, string | number | boolean | null> | null;
  created_at_text: string;
};

/**
 * One page of the organisation's audit log. `organizationId` must come from the verified request context; the
 * transaction (`ctx.withOrg`) is for the same organisation, so row-level security repeats the filter.
 */
export async function readAuditPage(
  tx: Tx,
  organizationId: string,
  options: AuditPageOptions,
): Promise<AuditLogResponse> {
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
  const { rows } = await tx.query<AuditRow>(
    `select id, action, entity_type, entity_id, actor_user_id, before, after,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_text
       from ps_app.audit_log
      where organization_id = $1::uuid
        and ($2::text is null or action = $2::text)
        and ($3::text is null or entity_type = $3::text)
        and ($4::timestamptz is null or (created_at, id) < ($4::timestamptz, $5::uuid))
      order by created_at desc, id desc
      limit $6::int`,
    [
      organizationId,
      options.action ?? null,
      options.entityType ?? null,
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      options.limit + 1,
    ],
  );
  const page = rows.slice(0, options.limit);
  const last = page[page.length - 1];
  const hasMore = rows.length > options.limit;
  return {
    items: page.map((row) => ({
      id: row.id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      actorUserId: row.actor_user_id,
      before: row.before,
      after: row.after,
      createdAt: row.created_at_text,
    })),
    nextCursor:
      hasMore && last !== undefined
        ? encodeCursor({ createdAt: last.created_at_text, id: last.id })
        : null,
  };
}
