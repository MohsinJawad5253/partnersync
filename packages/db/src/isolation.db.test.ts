// P1-11, table level: two organisations with overlapping data, every table, probed as the app role on ONE reused
// connection, directly and through PgBouncer (transaction mode). The tables come from the database catalogue, so a
// table without an isolation case fails here by name; the negative tests below show that both meta checks and the
// probes themselves can fail. Needs the Docker services (`pnpm test:db`); it fails, never skips, when they are down.
//
// Relies on (not repeated here): identity-schema.db.test.ts (the exact grants and policies of ADR 0024, constraint and
// audit_log append-only tests), identity-functions.db.test.ts (the SECURITY DEFINER functions with foreign ids),
// inventory.db.test.ts (checkRlsInventory and its negative cases), wrapper.db.test.ts and pooler.db.test.ts (withOrg).
// What this file adds is the generic, catalogue-driven pass over every table and the meta-checks.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "./db.js";
import {
  checkRlsInventory,
  loadAllowlist,
  type Queryable,
  type RlsAllowlist,
} from "./inventory.js";
import { createFixture, requireServices, type Fixture } from "./test-support/fixture.js";
import {
  findFunctionCaseProblems,
  findTableCaseProblems,
  probeExemptTable,
  probeTenantTable,
  seedAll,
  type ProbeEnv,
  type SeedState,
  type TableCase,
} from "./test-support/isolation.js";
import { TABLE_CASES } from "./test-support/isolation-cases.js";

let fx: Fixture;
let state: SeedState;
let allowlist: RlsAllowlist;
const dbs: Db[] = [];

beforeAll(async () => {
  await requireServices({ pooler: true });
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  allowlist = await loadAllowlist();
  state = await seedAll(fx, TABLE_CASES);
});

afterAll(async () => {
  await Promise.all(dbs.map((db) => db.end()));
  await fx?.dispose();
});

/** The superuser connection of the throwaway database, in the shape the catalogue checks take. */
const adminQ = (): Queryable => ({ query: (text, values) => fx.admin(text, values) });

/** The app role through the wrapper with ONE client, so every statement of a run reuses the same connection. */
function open(pooled: boolean): Db {
  const db = createDb({ connectionString: fx.urlFor(fx.roles.app, { pooled }), max: 1 });
  dbs.push(db);
  return db;
}

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)(
  "every table, as the app role on one reused connection, database %s",
  (_label, pooled) => {
    let env: ProbeEnv;
    beforeAll(() => {
      env = { db: open(pooled), fx, state };
    });

    it.each(TABLE_CASES.map((c) => [c.table, c] as const))(
      "tenant table %s: no cross-organisation read, change, delete or insert; nothing changed",
      async (_table, tc) => {
        expect(await probeTenantTable(env, tc)).toEqual([]);
      },
    );

    it.each([
      "ps_auth.user",
      "ps_auth.session",
      "ps_auth.account",
      "ps_auth.verification",
      "ps_meta.migrations",
    ])("exempt table %s is out of the app role's reach", async (table) => {
      expect(await probeExemptTable(env, table)).toEqual([]);
    });

    it("the probes are not vacuous: both organisations have rows in every tenant table, and the overlap is really there", async () => {
      for (const tc of TABLE_CASES) {
        const { rows } = await fx.admin<{ org: string; n: string }>(
          `select ${pg.escapeIdentifier(tc.orgColumn)}::text as org, count(*)::text as n from ${tc.table} group by 1`,
        );
        const counts = new Map(rows.map((r) => [r.org, Number(r.n)]));
        expect(counts.get(state.orgA), tc.table).toBeGreaterThan(0);
        expect(counts.get(state.orgB), tc.table).toBe(counts.get(state.orgA));
      }
      const names = await fx.admin<{ n: string }>(
        "select count(distinct name)::text as n from ps_app.organizations",
      );
      expect(names.rows[0]?.n).toBe("1"); // both organisations have the same name
      const both = await fx.admin<{ n: string }>(
        "select count(*)::text as n from ps_app.memberships where user_id = $1",
        [state.users.both],
      );
      expect(both.rows[0]?.n).toBe("2"); // one person in both
      const emails = await fx.admin<{ n: string }>(
        "select count(*)::text as n from ps_app.invitations where invited_email = 'shared@example.test'",
      );
      expect(emails.rows[0]?.n).toBe("2"); // the same invited email in both
      const stamps = await fx.admin<{ n: string }>(
        "select count(distinct created_at)::text as n from ps_app.audit_log",
      );
      expect(stamps.rows[0]?.n).toBe("1"); // equal timestamps
    });
  },
);

describe("meta: every table and every function has an isolation case (read from the catalogue)", () => {
  it("every table of the database is allowlisted as exempt or has a case, and every case has its table", async () => {
    expect(await findTableCaseProblems(adminQ(), TABLE_CASES, allowlist)).toEqual([]);
    // The same set the RLS inventory reads: row security is on, forced and has a policy everywhere.
    expect(await checkRlsInventory(adminQ(), allowlist)).toEqual([]);
  });

  it("the registry and the allowlist together name exactly the tables that exist", async () => {
    const { rows } = await fx.admin<{ fq: string }>(
      `select n.nspname || '.' || c.relname as fq from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r','p') and n.nspname like 'ps\\_%'`,
    );
    const named = [...TABLE_CASES.map((c) => c.table), ...allowlist.exempt.map((e) => e.table)];
    expect(named.sort()).toEqual(rows.map((r) => r.fq).sort());
  });

  it("every SECURITY DEFINER function of ps_identity is described in identity-functions.db.test.ts", async () => {
    const source = await readFile(
      fileURLToPath(new URL("./identity-functions.db.test.ts", import.meta.url)),
      "utf8",
    );
    expect(await findFunctionCaseProblems(adminQ(), source)).toEqual([]);
  });
});

describe("the meta checks and the probes can fail (scratch objects in the throwaway database)", () => {
  const cleanups: string[] = [];
  const arrange = async (setup: string, undo: string): Promise<void> => {
    cleanups.push(undo);
    await fx.admin(setup);
  };
  const cleanup = async (): Promise<void> => {
    for (const sql of cleanups.splice(0).reverse()) await fx.admin(sql);
  };

  it("a new tenant table without a case is named, in ps_app and anywhere else", async () => {
    await arrange(
      `create table ps_app.scratch_things (id uuid primary key default gen_random_uuid(), organization_id uuid not null);
       alter table ps_app.scratch_things enable row level security;
       alter table ps_app.scratch_things force row level security;
       create policy scratch_p on ps_app.scratch_things using (true);
       create table public.scratch_loose (id int)`,
      "drop table ps_app.scratch_things; drop table public.scratch_loose",
    );
    try {
      const problems = await findTableCaseProblems(adminQ(), TABLE_CASES, allowlist);
      expect(problems).toEqual([
        expect.stringContaining("ps_app.scratch_things: no isolation case"),
        expect.stringContaining("public.scratch_loose: no isolation case"),
      ]);
    } finally {
      await cleanup();
    }
    expect(await findTableCaseProblems(adminQ(), TABLE_CASES, allowlist)).toEqual([]);
  });

  it("a case for a table that is gone, a case for an exempt table, a duplicate and a wrong organisation column are named", async () => {
    const ghost: TableCase = {
      table: "ps_app.ghost",
      orgColumn: "organization_id",
      seed: async () => {},
    };
    const exempt: TableCase = { table: "ps_auth.user", orgColumn: "id", seed: async () => {} };
    const named = (table: string): TableCase => {
      const found = TABLE_CASES.find((c) => c.table === table);
      if (found === undefined) throw new Error(`no case for ${table}`);
      return found;
    };
    const dup: TableCase = { ...named("ps_app.memberships") };
    const wrongColumn: TableCase = { ...named("ps_app.invitations"), orgColumn: "tenant" };
    const problems = await findTableCaseProblems(
      adminQ(),
      [
        ...TABLE_CASES.filter((c) => c.table !== "ps_app.invitations"),
        dup,
        ghost,
        exempt,
        wrongColumn,
      ],
      allowlist,
    );
    expect(problems).toEqual(
      expect.arrayContaining([
        "ps_app.ghost: an isolation case names a table that does not exist",
        "ps_auth.user: has an isolation case but is allowlisted as exempt",
        "ps_app.memberships: two isolation cases for one table",
        'ps_app.invitations: the organisation column "tenant" does not exist',
      ]),
    );
    expect(problems).toHaveLength(4);
  });

  it("a ps_identity function with no test is named", async () => {
    const problems = await findFunctionCaseProblems(adminQ(), 'describe("list_my_memberships"');
    expect(problems).toEqual(
      expect.arrayContaining([expect.stringContaining("ps_identity.get_membership")]),
    );
    expect(problems.length).toBeGreaterThanOrEqual(5);
  });

  it("the probes fail on a table whose policy lets every organisation see every row", async () => {
    await arrange(
      `create table ps_app.scratch_leaky (id uuid primary key default gen_random_uuid(), organization_id uuid not null, note text);
       alter table ps_app.scratch_leaky enable row level security;
       alter table ps_app.scratch_leaky force row level security;
       create policy leak_all on ps_app.scratch_leaky for all to ${pg.escapeIdentifier(fx.roles.app)} using (true) with check (true);
       grant select, insert, update, delete, truncate on ps_app.scratch_leaky to ${pg.escapeIdentifier(fx.roles.app)}`,
      "drop table ps_app.scratch_leaky",
    );
    const leaky: TableCase = {
      table: "ps_app.scratch_leaky",
      orgColumn: "organization_id",
      seed: async (f, s) => {
        for (const org of [s.orgA, s.orgB]) {
          await f.admin(
            "insert into ps_app.scratch_leaky (organization_id, note) values ($1, 'same')",
            [org],
          );
        }
      },
      insert: (orgId) => ({
        sql: "insert into ps_app.scratch_leaky (organization_id, note) values ($1, 'new')",
        values: [orgId],
      }),
    };
    try {
      await leaky.seed(fx, state);
      const problems = await probeTenantTable({ db: open(false), fx, state }, leaky);
      const text = problems.join("\n");
      expect(text).toContain(
        "ps_app.scratch_leaky: under A, SELECT of the table: expected 1 rows, got 2",
      );
      expect(text).toContain("under A, SELECT with the other organisation's id: expected 0 rows");
      expect(text).toContain("with no organisation set, SELECT: expected 0 rows, got 2");
      expect(text).toContain("under A, DELETE of B's rows: expected 0 rows");
      expect(text).toContain("under A, UPDATE of note on B's rows: expected 0 rows");
      expect(text).toContain("under A, INSERT with B's organisation id: expected SQLSTATE 42501");
      expect(text).toContain("the app role holds TRUNCATE");
    } finally {
      await cleanup();
    }
  });

  it("the probes fail when the app role may INSERT and the case has no insert(), and on an exempt table the app role can read", async () => {
    await arrange(
      `create table ps_app.scratch_open (id uuid primary key default gen_random_uuid(), organization_id uuid not null);
       alter table ps_app.scratch_open enable row level security;
       alter table ps_app.scratch_open force row level security;
       create policy open_sel on ps_app.scratch_open for select to ${pg.escapeIdentifier(fx.roles.app)}
         using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
       create policy open_ins on ps_app.scratch_open for insert to ${pg.escapeIdentifier(fx.roles.app)}
         with check (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
       grant select, insert on ps_app.scratch_open to ${pg.escapeIdentifier(fx.roles.app)}`,
      "drop table ps_app.scratch_open",
    );
    const open1: TableCase = {
      table: "ps_app.scratch_open",
      orgColumn: "organization_id",
      seed: async (f, s) => {
        for (const org of [s.orgA, s.orgB]) {
          await f.admin("insert into ps_app.scratch_open (organization_id) values ($1)", [org]);
        }
      },
    };
    try {
      await open1.seed(fx, state);
      expect(await probeTenantTable({ db: open(false), fx, state }, open1)).toEqual([
        "ps_app.scratch_open: the app role may INSERT, so the case needs an insert() that builds a valid row",
      ]);
      // The same table treated as exempt: the app role can read it, which the exempt probe reports.
      const exempt = await probeExemptTable({ db: open(false), fx, state }, "ps_app.scratch_open");
      expect(exempt).toEqual(
        expect.arrayContaining(["ps_app.scratch_open: the app role holds SELECT"]),
      );
    } finally {
      await cleanup();
    }
  });
});
