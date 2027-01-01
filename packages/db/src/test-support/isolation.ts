// Table-level isolation suite (P1-11). Test support only: nothing here is shipped (tsconfig.build.json excludes
// src/test-support) and everything is synthetic.
//
// What it does, in three parts:
//   1. `TABLE_CASES` (isolation-cases.ts) is a registry with one entry per tenant table: how to seed two organisations
//      with OVERLAPPING data (same names, same invited emails, same roles, a person in both, equal timestamps) and,
//      for a table the app role may INSERT into, a valid INSERT.
//   2. `findTableCaseProblems` reads the TABLES FROM THE DATABASE CATALOGUE and returns a problem for every table that is
//      neither allowlisted (rls-allowlist.json) nor in the registry, and for every registry entry whose table is gone.
//      A new table without an isolation case therefore fails CI by name.
//   3. `probeTenantTable` is the generic probe set. It is the same for every table and reads what the app role may do
//      from the catalogue (has_table_privilege, has_column_privilege): as the app role under organisation A's context a
//      SELECT of B's rows returns nothing, UPDATE and DELETE touch nothing of B's, INSERT with B's organisation id is
//      refused, changing the organisation column is refused, and with no organisation set every table returns no rows.
//      For a privilege the role lacks it asserts SQLSTATE 42501. Every probe runs in a transaction that is rolled back;
//      the fingerprints of the tables before and after must be identical.
// The probes RETURN problems instead of asserting, so a negative test can show that they fail on a broken table.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import type { Db, Tx } from "../db.js";
import type { Queryable, RlsAllowlist } from "../inventory.js";
import type { Fixture } from "./fixture.js";

export interface SeedState {
  /** The one timestamp every seeded row of both organisations carries (equal timestamps). */
  at: string;
  orgA: string;
  orgB: string;
  /** u-a is in A only, u-b in B only, u-both in both. Same display name for all three. */
  users: { a: string; b: string; both: string };
  /** Membership ids by "A:u-a" and so on, filled by the memberships case. */
  memberships: Record<string, string>;
}

export interface TableCase {
  /** "schema.table". */
  table: string;
  /** The column that holds the organisation: `organization_id`, or `id` for the tenant root. */
  orgColumn: string;
  /** Inserts rows for BOTH organisations as the superuser. Cases run in registry order (foreign keys). */
  seed(fx: Fixture, s: SeedState): Promise<void>;
  /**
   * A valid INSERT of one row for the given organisation. Required when the app role holds INSERT on the table: the
   * probe uses it for the control (own organisation works) and for the refusal (another organisation's id).
   */
  insert?(orgId: string, s: SeedState): { sql: string; values: unknown[] };
}

export const qualified = (table: string): string => {
  const dot = table.indexOf(".");
  return `${pg.escapeIdentifier(table.slice(0, dot))}.${pg.escapeIdentifier(table.slice(dot + 1))}`;
};

export const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();
export const randomToken = (): string => randomBytes(32).toString("base64url");

/** Creates the three users (a person in both organisations among them) and the two organisation ids. */
export async function createSeedState(fx: Fixture): Promise<SeedState> {
  const users = { a: "u-a", b: "u-b", both: "u-both" };
  for (const id of Object.values(users)) {
    await fx.admin(
      `insert into ps_auth."user" (id, name, email, "emailVerified") values ($1, 'Same Name', $2, false)`,
      [id, `${id}@example.test`],
    );
  }
  return {
    at: "2026-01-02T03:04:05.678901+00:00",
    orgA: randomUUID(),
    orgB: randomUUID(),
    users,
    memberships: {},
  };
}

export async function seedAll(fx: Fixture, cases: readonly TableCase[]): Promise<SeedState> {
  const state = await createSeedState(fx);
  for (const c of cases) await c.seed(fx, state);
  return state;
}

// --- the catalogue ----------------------------------------------------------------------------------------------

/** Every ordinary and partitioned table of every non-system schema, as "schema.table". Same filter as inventory.ts. */
export async function listCatalogTables(db: Queryable): Promise<string[]> {
  const { rows } = await db.query(
    `select n.nspname || '.' || c.relname as fq
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p')
        and n.nspname not in ('pg_catalog', 'information_schema')
        and n.nspname not like 'pg\\_toast%'
        and n.nspname not like 'pg\\_temp\\_%'
      order by 1`,
  );
  return (rows as { fq: string }[]).map((r) => r.fq);
}

/**
 * The meta check: every table of the database is exempt (allowlist, with a reason) or has a registry case, and every
 * case names a table that exists and is not exempt. Returns problems that name the table.
 */
export async function findTableCaseProblems(
  db: Queryable,
  cases: readonly TableCase[],
  allowlist: RlsAllowlist,
): Promise<string[]> {
  const problems: string[] = [];
  const tables = await listCatalogTables(db);
  const exempt = new Set(allowlist.exempt.map((e) => e.table));
  const byTable = new Map<string, TableCase>();
  for (const c of cases) {
    if (byTable.has(c.table)) problems.push(`${c.table}: two isolation cases for one table`);
    byTable.set(c.table, c);
  }
  for (const table of tables) {
    if (exempt.has(table) || byTable.has(table)) continue;
    problems.push(
      `${table}: no isolation case. Add a TableCase to packages/db/src/test-support/isolation-cases.ts ` +
        `(or, for a table that holds no tenant data, an entry with a reason to rls-allowlist.json)`,
    );
  }
  for (const c of cases) {
    if (!tables.includes(c.table))
      problems.push(`${c.table}: an isolation case names a table that does not exist`);
    if (exempt.has(c.table))
      problems.push(`${c.table}: has an isolation case but is allowlisted as exempt`);
    if (tables.includes(c.table)) {
      const { rows } = await db.query(
        `select 1 from pg_attribute where attrelid = $1::regclass and attname = $2 and attnum > 0 and not attisdropped`,
        [qualified(c.table), c.orgColumn],
      );
      if (rows.length === 0)
        problems.push(`${c.table}: the organisation column "${c.orgColumn}" does not exist`);
    }
  }
  return problems;
}

/** Every SECURITY DEFINER function of ps_identity must be described by a `describe("name"` in the function tests. */
export async function findFunctionCaseProblems(
  db: Queryable,
  testSource: string,
): Promise<string[]> {
  const { rows } = await db.query(
    `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'ps_identity' order by 1`,
  );
  const problems: string[] = [];
  for (const { proname } of rows as { proname: string }[]) {
    if (!testSource.includes(`describe("${proname}"`)) {
      problems.push(
        `ps_identity.${proname}: no describe("${proname}") in identity-functions.db.test.ts (every function is tested with another organisation's ids)`,
      );
    }
  }
  return problems;
}

// --- privileges and fingerprints (read as the superuser) --------------------------------------------------------

export interface Privileges {
  select: boolean;
  insert: boolean;
  update: boolean;
  delete: boolean;
  truncate: boolean;
  /** Columns the role may UPDATE (a table-level UPDATE counts for every column). */
  updatableColumns: string[];
  otherColumns: string[];
}

export async function privilegesOf(fx: Fixture, role: string, table: string): Promise<Privileges> {
  const t = qualified(table);
  const flags = await fx.admin<Record<string, boolean>>(
    `select has_table_privilege($1, $2::regclass, 'SELECT') as sel,
            has_table_privilege($1, $2::regclass, 'INSERT') as ins,
            has_table_privilege($1, $2::regclass, 'UPDATE') as upd,
            has_table_privilege($1, $2::regclass, 'DELETE') as del,
            has_table_privilege($1, $2::regclass, 'TRUNCATE') as trunc`,
    [role, t],
  );
  const columns = await fx.admin<{ attname: string; upd: boolean }>(
    `select a.attname, has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE') as upd
       from pg_attribute a
      where a.attrelid = $2::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`,
    [role, t],
  );
  const f = flags.rows[0] ?? {};
  return {
    select: f.sel === true,
    insert: f.ins === true,
    update: f.upd === true,
    delete: f.del === true,
    truncate: f.trunc === true,
    updatableColumns: columns.rows.filter((c) => c.upd).map((c) => c.attname),
    otherColumns: columns.rows.filter((c) => !c.upd).map((c) => c.attname),
  };
}

export interface Fingerprint {
  n: number;
  hash: string;
}

/** Row count and a hash of every row's text, in a fixed order, optionally for one organisation. */
export async function fingerprint(
  fx: Fixture,
  table: string,
  where?: { column: string; value: string },
): Promise<Fingerprint> {
  const filter = where === undefined ? "" : `where ${pg.escapeIdentifier(where.column)} = $1`;
  const { rows } = await fx.admin<{ n: string; h: string }>(
    `select count(*)::text as n, md5(coalesce(string_agg(t::text, E'\\n' order by t::text), '')) as h
       from ${qualified(table)} t ${filter}`,
    where === undefined ? [] : [where.value],
  );
  return { n: Number(rows[0]?.n), hash: rows[0]?.h ?? "" };
}

// --- running statements as the app role -------------------------------------------------------------------------

export type Context = string | null | "empty";

export interface Outcome {
  rowCount: number;
  rows: Record<string, unknown>[];
  /** SQLSTATE when the statement failed. */
  code?: string;
}

class Rollback extends Error {}

/**
 * Runs one statement as the app role in a transaction that is ALWAYS rolled back. `ctx` is an organisation id (withOrg),
 * null (a transaction with no organisation set) or "empty" (app.org_id set to the empty string).
 */
export async function runRolledBack(
  db: Db,
  ctx: Context,
  sql: string,
  values: unknown[] = [],
): Promise<Outcome> {
  let outcome: Outcome | undefined;
  const body = async (tx: Tx): Promise<void> => {
    if (ctx === "empty") await tx.query("select set_config('app.org_id', '', true)");
    const result = await tx.query(sql, values);
    outcome = { rowCount: result.rowCount, rows: result.rows };
    throw new Rollback();
  };
  try {
    await (ctx === null || ctx === "empty" ? db.transaction(body) : db.withOrg(ctx, body));
  } catch (error) {
    if (error instanceof Rollback && outcome !== undefined) return outcome;
    const code = (error as { code?: unknown }).code;
    return { rowCount: 0, rows: [], code: typeof code === "string" ? code : "no-sqlstate" };
  }
  return { rowCount: 0, rows: [], code: "no-outcome" };
}

export interface ProbeEnv {
  /** The app role through the wrapper (one reused connection, direct or through the pooler). */
  db: Db;
  fx: Fixture;
  state: SeedState;
}

// --- the generic probes ----------------------------------------------------------------------------------------

const DENIED = "42501";

/** Returns the problems found (empty means the table is isolated). Every statement is rolled back. */
export async function probeTenantTable(env: ProbeEnv, tc: TableCase): Promise<string[]> {
  const { db, fx, state: s } = env;
  const t = qualified(tc.table);
  const col = pg.escapeIdentifier(tc.orgColumn);
  const problems: string[] = [];
  const bad = (message: string): void => void problems.push(`${tc.table}: ${message}`);
  const expectCode = (what: string, outcome: Outcome, code: string): void => {
    if (outcome.code !== code)
      bad(`${what}: expected SQLSTATE ${code}, got ${outcome.code ?? "success"}`);
  };
  const expectRows = (what: string, outcome: Outcome, n: number): void => {
    if (outcome.code !== undefined) bad(`${what}: failed with SQLSTATE ${outcome.code}`);
    else if (outcome.rowCount !== n) bad(`${what}: expected ${n} rows, got ${outcome.rowCount}`);
  };

  const priv = await privilegesOf(fx, fx.roles.app, tc.table);
  const where = (org: string) => ({ column: tc.orgColumn, value: org });
  const before = {
    all: await fingerprint(fx, tc.table),
    a: await fingerprint(fx, tc.table, where(s.orgA)),
    b: await fingerprint(fx, tc.table, where(s.orgB)),
  };
  if (before.a.n === 0 || before.b.n === 0) {
    bad("the seed left an organisation without rows, so the probes would prove nothing");
  }
  if (before.a.n + before.b.n !== before.all.n) bad("the table holds rows of neither organisation");

  // 1. Reads.
  const readOrg = `select ${col}::text as org from ${t}`;
  if (priv.select) {
    for (const [name, org, own] of [
      ["A", s.orgA, before.a.n],
      ["B", s.orgB, before.b.n],
    ] as const) {
      const other = org === s.orgA ? s.orgB : s.orgA;
      const own1 = await runRolledBack(db, org, readOrg);
      expectRows(`under ${name}, SELECT of the table`, own1, own);
      if (own1.rows.some((r) => r["org"] !== org))
        bad(`under ${name}, SELECT returned a row of another organisation`);
      expectRows(
        `under ${name}, SELECT with the other organisation's id`,
        await runRolledBack(db, org, `${readOrg} where ${col} = $1`, [other]),
        0,
      );
      expectRows(
        `under ${name}, SELECT of every row that is not ${name}'s`,
        await runRolledBack(db, org, `${readOrg} where ${col} <> $1`, [org]),
        0,
      );
      const widened = await runRolledBack(db, org, `${readOrg} where true or ${col} = $1`, [other]);
      expectRows(`under ${name}, SELECT with "or true"`, widened, own);
      const count = await runRolledBack(db, org, `select count(*)::int as n from ${t}`);
      if (count.rows[0]?.["n"] !== own)
        bad(`under ${name}, count(*) saw ${String(count.rows[0]?.["n"])} rows, expected ${own}`);
    }
    for (const [label, ctx] of [
      ["no organisation set", null],
      ["an empty organisation", "empty"],
    ] as const) {
      expectRows(`with ${label}, SELECT`, await runRolledBack(db, ctx, `select * from ${t}`), 0);
    }
    const plain = await db.query(`select * from ${t}`);
    if (plain.rowCount !== 0)
      bad(`a plain query outside any transaction saw ${plain.rowCount} rows`);
  } else {
    expectCode("SELECT without the privilege", await runRolledBack(db, s.orgA, readOrg), DENIED);
  }

  // 2. UPDATE: only own rows, nothing of B's; the organisation column cannot be changed.
  for (const column of priv.updatableColumns) {
    const c = pg.escapeIdentifier(column);
    const touchB = await runRolledBack(
      db,
      s.orgA,
      `update ${t} set ${c} = ${c} where ${col} = $1`,
      [s.orgB],
    );
    expectRows(`under A, UPDATE of ${column} on B's rows`, touchB, 0);
    expectRows(
      `under A, UPDATE of ${column} on every row`,
      await runRolledBack(db, s.orgA, `update ${t} set ${c} = ${c}`),
      before.a.n,
    );
    expectRows(
      `with no organisation, UPDATE of ${column}`,
      await runRolledBack(db, null, `update ${t} set ${c} = ${c}`),
      0,
    );
  }
  for (const column of priv.otherColumns.slice(0, 3)) {
    const c = pg.escapeIdentifier(column);
    expectCode(
      `under A, UPDATE of ${column} (no privilege)`,
      await runRolledBack(db, s.orgA, `update ${t} set ${c} = ${c} where ${col} = $1`, [s.orgB]),
      DENIED,
    );
  }
  expectCode(
    "under A, moving A's rows to B (UPDATE of the organisation column)",
    await runRolledBack(db, s.orgA, `update ${t} set ${col} = $1 where ${col} = $2`, [
      s.orgB,
      s.orgA,
    ]),
    DENIED,
  );
  expectCode(
    "under A, moving B's rows to A (UPDATE of the organisation column)",
    await runRolledBack(db, s.orgA, `update ${t} set ${col} = $1 where ${col} = $2`, [
      s.orgA,
      s.orgB,
    ]),
    DENIED,
  );

  // 3. DELETE.
  if (priv.delete) {
    expectRows(
      "under A, DELETE of B's rows",
      await runRolledBack(db, s.orgA, `delete from ${t} where ${col} = $1`, [s.orgB]),
      0,
    );
    expectRows(
      "under A, DELETE of every row",
      await runRolledBack(db, s.orgA, `delete from ${t}`),
      before.a.n,
    );
    expectRows(
      "with no organisation, DELETE of every row",
      await runRolledBack(db, null, `delete from ${t}`),
      0,
    );
  } else {
    expectCode(
      "under A, DELETE of B's rows (no privilege)",
      await runRolledBack(db, s.orgA, `delete from ${t} where ${col} = $1`, [s.orgB]),
      DENIED,
    );
    expectCode(
      "with no organisation, DELETE (no privilege)",
      await runRolledBack(db, null, `delete from ${t}`),
      DENIED,
    );
  }

  // 4. TRUNCATE is never allowed to the app role.
  if (priv.truncate) bad("the app role holds TRUNCATE");
  expectCode("under A, TRUNCATE", await runRolledBack(db, s.orgA, `truncate ${t}`), DENIED);

  // 5. INSERT.
  if (priv.insert) {
    if (tc.insert === undefined) {
      bad("the app role may INSERT, so the case needs an insert() that builds a valid row");
    } else {
      const own = tc.insert(s.orgA, s);
      expectRows(
        "under A, INSERT of an own row (the control)",
        await runRolledBack(db, s.orgA, own.sql, own.values),
        1,
      );
      const foreign = tc.insert(s.orgB, s);
      expectCode(
        "under A, INSERT with B's organisation id",
        await runRolledBack(db, s.orgA, foreign.sql, foreign.values),
        DENIED,
      );
      expectCode(
        "with no organisation, INSERT of an A row",
        await runRolledBack(db, null, own.sql, own.values),
        DENIED,
      );
      expectCode(
        "with an empty organisation, INSERT of an A row",
        await runRolledBack(db, "empty", own.sql, own.values),
        DENIED,
      );
    }
  } else {
    expectCode(
      "under A, INSERT (no privilege)",
      await runRolledBack(db, s.orgA, `insert into ${t} default values`),
      DENIED,
    );
  }

  // 6. Nothing changed, in either organisation.
  const after = {
    all: await fingerprint(fx, tc.table),
    a: await fingerprint(fx, tc.table, where(s.orgA)),
    b: await fingerprint(fx, tc.table, where(s.orgB)),
  };
  if (JSON.stringify(after) !== JSON.stringify(before))
    bad("the probes changed rows in the database");
  return problems;
}

/** An exempt table (Better Auth, migration bookkeeping) must be out of the app role's reach altogether. */
export async function probeExemptTable(env: ProbeEnv, table: string): Promise<string[]> {
  const { db, fx, state: s } = env;
  const problems: string[] = [];
  const priv = await privilegesOf(fx, fx.roles.app, table).catch(() => null);
  // A schema the role cannot even see may make the catalogue lookups fail for it; the SELECT below is the real proof.
  if (priv !== null) {
    for (const [name, held] of Object.entries({
      SELECT: priv.select,
      INSERT: priv.insert,
      UPDATE: priv.update || priv.updatableColumns.length > 0,
      DELETE: priv.delete,
      TRUNCATE: priv.truncate,
    })) {
      if (held) problems.push(`${table}: the app role holds ${name}`);
    }
  }
  for (const [label, ctx] of [
    ["under A", s.orgA],
    ["with no organisation", null],
  ] as const) {
    const outcome = await runRolledBack(db, ctx, `select * from ${qualified(table)}`);
    if (outcome.code !== DENIED) {
      problems.push(
        `${table}: ${label}, SELECT expected SQLSTATE ${DENIED}, got ${outcome.code ?? "success"}`,
      );
    }
  }
  return problems;
}
