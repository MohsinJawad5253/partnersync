// writeAudit: the one way the API writes an audit row (P1-10, ADR 0015, ADR 0025).
//
//   await ctx.withOrg(async (tx) => {
//     await tx.query("update ...");                       // the change
//     await writeAudit(tx, ctx.org, {                     // its audit row, SAME transaction
//       action: "member.role_changed",
//       entityType: "membership",
//       entityId: membershipId,
//       before: { membership_id: membershipId, user_id: userId, role: "viewer" },
//       after: { membership_id: membershipId, user_id: userId, role: "finance" },
//     });
//   });
//
// - The actor and the organisation come from the verified `OrgContext` (session, header, membership) and from nowhere
//   else. The event has no field for either, so a handler cannot pass them, and the type test says so.
// - The insert uses the transaction handle of `ctx.withOrg`. If it fails (row-level security, a constraint, the
//   database), the error propagates, the transaction rolls back and the change is not saved. There is no catch here.
// - `before` and `after` take only the keys the catalogue allows for that action, with values of the allowed kind
//   (catalogue.ts). Anything else throws a TypeError before any SQL runs. The message names the action and, for a
//   key that is shaped like a normal key, the key; it never repeats a value.
import {
  AUDIT_ACTION_ENTITY,
  type AuditAction,
  type AuditEntityTypeOf,
} from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import { AUDIT_ALLOWLIST, type KeyKind } from "./catalogue.js";
import { isRealInstant } from "./instant.js";

/** The part of the verified request context the audit row is stamped with. Pass `ctx.org`. */
export interface AuditContext {
  readonly actorUserId: string;
  readonly organizationId: string;
}

export type AuditValue = string | number | boolean | null;
export type AuditValues = Readonly<Record<string, AuditValue>>;

/**
 * One event of the catalogue. `entityType` must be the one that belongs to `action` (the type enforces it). There is no
 * actor, no organisation and no timestamp field on purpose.
 */
export type AuditEvent = {
  [A in AuditAction]: {
    readonly action: A;
    readonly entityType: AuditEntityTypeOf<A>;
    readonly entityId: string;
    readonly before?: AuditValues | null;
    readonly after?: AuditValues | null;
  };
}[AuditAction];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
/** A key whose name says it is personal or secret. Refused even if someone adds it to the allowlist by mistake. */
const PERSONAL_KEY = /email|name|token|password|secret|cookie|hash|authorization|phone/i;
/** Something@something: a value that looks like an email address. */
const EMAIL_LIKE = /[^\s@]+@[^\s@]+/;
/** 32 or more characters of base64, base64url or hex alphabet: a value that looks like a token. */
const TOKEN_LIKE = /[A-Za-z0-9+/_=-]{32,}/;

/** Keys are shown in messages only when they are plain identifiers, so a key cannot smuggle a value into a log. */
const safeKey = (key: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]{0,59}$/.test(key) ? key : "<key>";

function fail(action: string, message: string): never {
  throw new TypeError(`audit ${action}: ${message}`);
}

function checkKind(action: string, label: string, kind: KeyKind, value: unknown): void {
  const where = `${label} must be ${kind.kind}`;
  switch (kind.kind) {
    case "uuid":
      if (typeof value !== "string" || !UUID.test(value)) fail(action, where);
      return;
    case "userId":
      if (typeof value !== "string" || !USER_ID.test(value)) fail(action, where);
      return;
    case "enum":
      if (typeof value !== "string" || !kind.values.includes(value)) fail(action, where);
      return;
    case "timestamp":
      if (typeof value !== "string" || !TIMESTAMP.test(value) || !isRealInstant(value))
        fail(action, where);
      return;
    case "count":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        fail(action, where);
      return;
    case "flag":
      if (typeof value !== "boolean") fail(action, where);
      return;
  }
}

function checkValues(
  action: AuditAction,
  part: "before" | "after",
  values: unknown,
): AuditValues | null {
  if (values === undefined || values === null) return null;
  const proto: unknown =
    typeof values === "object" ? (Object.getPrototypeOf(values) as unknown) : undefined;
  if (
    typeof values !== "object" ||
    Array.isArray(values) ||
    (proto !== Object.prototype && proto !== null)
  ) {
    fail(action, `${part} must be a plain object`);
  }
  const allowed = AUDIT_ALLOWLIST[action][part];
  for (const [key, value] of Object.entries(values)) {
    if (PERSONAL_KEY.test(key))
      fail(action, `${part} key ${safeKey(key)} looks personal or secret`);
    const kind = Object.hasOwn(allowed, key) ? allowed[key] : undefined;
    if (kind === undefined) fail(action, `${part} key ${safeKey(key)} is not allowed`);
    if (value === null) continue;
    if (typeof value === "string") {
      if (EMAIL_LIKE.test(value))
        fail(action, `${part}.${safeKey(key)} looks like an email address`);
      // Identifiers (uuid, user id) are long by nature and are checked strictly by their kind below.
      if (kind.kind !== "uuid" && kind.kind !== "userId" && TOKEN_LIKE.test(value))
        fail(action, `${part}.${safeKey(key)} looks like a token`);
    }
    checkKind(action, `${part}.${safeKey(key)}`, kind, value);
  }
  return values as AuditValues;
}

/** Throws a TypeError unless the event is in the catalogue and its snapshots hold only allowed, non-personal values. */
export function validateAuditEvent(event: AuditEvent): {
  before: AuditValues | null;
  after: AuditValues | null;
} {
  const action: unknown = event.action;
  if (typeof action !== "string" || !Object.hasOwn(AUDIT_ACTION_ENTITY, action)) {
    throw new TypeError("audit: the action is not in the catalogue");
  }
  const known = action as AuditAction;
  if (event.entityType !== AUDIT_ACTION_ENTITY[known]) {
    fail(known, `entityType must be ${AUDIT_ACTION_ENTITY[known]}`);
  }
  if (typeof event.entityId !== "string" || !UUID.test(event.entityId)) {
    fail(known, "entityId must be a UUID");
  }
  return {
    before: checkValues(known, "before", event.before),
    after: checkValues(known, "after", event.after),
  };
}

/**
 * Inserts one audit row through `tx` (the transaction of `ctx.withOrg`) and returns its id. The actor and the
 * organisation come from `ctx`. The row-level-security policy of audit_log additionally requires the organisation to be
 * the one set for this transaction, so a context for another organisation fails here.
 */
export async function writeAudit(tx: Tx, ctx: AuditContext, event: AuditEvent): Promise<string> {
  if (typeof ctx.actorUserId !== "string" || !USER_ID.test(ctx.actorUserId)) {
    throw new TypeError("audit: the context has no valid actor");
  }
  if (typeof ctx.organizationId !== "string" || !UUID.test(ctx.organizationId)) {
    throw new TypeError("audit: the context has no valid organisation");
  }
  const { before, after } = validateAuditEvent(event);
  const { rows } = await tx.query<{ id: string }>(
    `insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, before, after)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
     returning id`,
    [
      ctx.organizationId.toLowerCase(),
      ctx.actorUserId,
      event.action,
      event.entityType,
      event.entityId.toLowerCase(),
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("the audit insert returned no row");
  return id;
}
