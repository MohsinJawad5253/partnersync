// Database side of the markers (P1-13): the run ledger, the inspection that the refusal rule uses, and the cleanup.
// Everything here runs as the admin role (Supabase's `postgres`, locally a non-superuser stand-in), except the membership
// delete of the cleanup, which runs as the app role inside `withOrg` exactly like the product does.
//
// Why the admin reads organisations through the definer role: every identity table has FORCE ROW LEVEL SECURITY, and the
// admin has no policy of its own (and may not have BYPASSRLS). The definer role has a read policy on organisations that
// is not limited to one organisation, and the admin may `SET ROLE` to it (migration 0001 makes sure). Reading is all this
// is used for. Memberships, invitations, reset links and audit rows each carry an organisation id with a foreign key, so
// when every organisation is accounted for, so is everything that hangs from one.
import pg from "pg";
import { emailPatternFor, orgNamePatternFor } from "./markers.mjs";

const q = pg.escapeIdentifier;

export async function ledgerExists(admin) {
  const { rows } = await admin.query("select to_regclass('identity_proof.runs') is not null as ok");
  return Boolean(rows[0]?.ok);
}

export async function ensureLedger(admin) {
  await admin.query(`
    create schema if not exists identity_proof;
    create table if not exists identity_proof.runs (
      run_id text primary key check (run_id ~ '^[0-9a-f]{8}$'),
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      cleaned_at timestamptz
    );
    revoke all on schema identity_proof from public;
    revoke all on identity_proof.runs from public;
  `);
}

/** run id -> { finished, cleaned }. Empty when there is no ledger yet. */
export async function readRuns(admin) {
  if (!(await ledgerExists(admin))) return new Map();
  const { rows } = await admin.query(
    "select run_id, finished_at is not null as finished, cleaned_at is not null as cleaned from identity_proof.runs",
  );
  return new Map(rows.map((r) => [r.run_id, { finished: r.finished, cleaned: r.cleaned }]));
}

export async function startRun(admin, runId) {
  await admin.query("insert into identity_proof.runs (run_id) values ($1)", [runId]);
}

export async function finishRun(admin, runId) {
  await admin.query("update identity_proof.runs set finished_at = now() where run_id = $1", [
    runId,
  ]);
}

/** Reads inside a transaction as the definer role. Throws when the role cannot be assumed. */
async function asDefiner(admin, definerRole, fn) {
  await admin.query("begin");
  try {
    await admin.query(`set local role ${q(definerRole)}`);
    const out = await fn();
    await admin.query("commit");
    return out;
  } catch (error) {
    await admin.query("rollback").catch(() => undefined);
    throw error;
  }
}

/** What the project holds, as far as the refusal rule needs it. Row content is returned only to be counted. */
export async function collectFacts(admin, definerRole) {
  const { rows } = await admin.query(
    `select n.nspname || '.' || c.relname as fq
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and (n.nspname like 'ps\\_%' or n.nspname = 'identity_proof')
     order by 1`,
  );
  const tables = rows.map((r) => r.fq);
  let orgNames = [];
  if (tables.includes("ps_app.organizations")) {
    orgNames = await asDefiner(admin, definerRole, async () =>
      (await admin.query("select name from ps_app.organizations")).rows.map((r) => r.name),
    );
  }
  let userEmails = [];
  if (tables.includes("ps_auth.user")) {
    userEmails = (await admin.query('select email from ps_auth."user"')).rows.map((r) => r.email);
  }
  let verificationRows = 0;
  if (tables.includes("ps_auth.verification")) {
    verificationRows = (await admin.query("select count(*)::int as n from ps_auth.verification"))
      .rows[0].n;
  }
  return { tables, orgNames, userEmails, verificationRows };
}

/** The ids of the organisations of one run, read through the definer role. */
export async function markedOrgIds(admin, definerRole, runId) {
  return asDefiner(admin, definerRole, async () =>
    (
      await admin.query("select id from ps_app.organizations where name ~ $1 order by name", [
        orgNamePatternFor(runId),
      ])
    ).rows.map((r) => r.id),
  );
}

/**
 * Removes what one run created, as far as it can be removed:
 *   - its memberships (as the app role, under each organisation, so the rows go through row-level security; reset links
 *     of a membership go with it by the cascade of migration 0006),
 *   - its people (Better Auth rows: user, account, session) as the owner of the Better Auth tables.
 * It keeps, on purpose, the organisations, the invitations and the audit rows: audit_log is append-only for every role
 * including the owner (migration 0005, SQLSTATE 42501), and organisations and invitations are tied to it by foreign keys
 * that restrict deletes. The kept rows stay marked with the run id, so the next run recognises them.
 */
export async function cleanupRun({ admin, db, definerRole, runId }) {
  const orgIds = await markedOrgIds(admin, definerRole, runId);
  let memberships = 0;
  for (const id of orgIds) {
    const result = await db.withOrg(id, (tx) => tx.query("delete from ps_app.memberships"));
    memberships += result.rowCount;
  }
  const users = await admin.query('delete from ps_auth."user" where email ~ $1', [
    emailPatternFor(runId),
  ]);
  await admin.query("update identity_proof.runs set cleaned_at = now() where run_id = $1", [runId]);
  return { organisations: orgIds.length, memberships, users: users.rowCount ?? 0 };
}

/** After a cleanup: how many marked people and marked memberships are left (both should be 0). */
export async function leftovers({ admin, definerRole, runId }) {
  const users = (
    await admin.query('select count(*)::int as n from ps_auth."user" where email ~ $1', [
      emailPatternFor(runId),
    ])
  ).rows[0].n;
  const memberships = await asDefiner(
    admin,
    definerRole,
    async () =>
      (
        await admin.query(
          `select count(*)::int as n from ps_app.memberships m
         join ps_app.organizations o on o.id = m.organization_id where o.name ~ $1`,
          [orgNamePatternFor(runId)],
        )
      ).rows[0].n,
  );
  return { users, memberships };
}
