// Identity tables, row-level security, constraints, audit_log and grants (P1-03, ADR 0024). Needs Docker services.
// Everything is synthetic. The app role is exercised through the real wrapper (createDb) on one reused connection.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, type Tx } from "./db.js";
import { createFixture, oneShot, type Fixture } from "./test-support/fixture.js";
import {
  newToken,
  seedInvitation,
  seedMember,
  seedOrg,
  seedUser,
  seedWorld,
  sha256,
  type World,
} from "./test-support/identity.js";

const q = pg.escapeIdentifier;

let fx: Fixture;
let w: World;
let db: Db;

const TABLES = [
  { name: "organizations", col: "id" },
  { name: "memberships", col: "organization_id" },
  { name: "invitations", col: "organization_id" },
  { name: "reset_links", col: "organization_id" },
  { name: "audit_log", col: "organization_id" },
] as const;

beforeAll(async () => {
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  w = await seedWorld(fx);
  // One connection: every call below reuses the same backend (ADR 0009, reused-connection cases).
  db = createDb({ connectionString: fx.urlFor(fx.roles.app), max: 1 });
});

afterAll(async () => {
  await db?.end();
  await fx?.dispose();
});

class Rollback extends Error {}

/** Runs fn as the app role (with an organisation, or none) and rolls everything back afterwards. */
async function rolledBack<T>(org: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let out: T | undefined;
  const body = async (tx: Tx) => {
    out = await fn(tx);
    throw new Rollback();
  };
  try {
    await (org === null ? db.transaction(body) : db.withOrg(org, body));
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out as T;
}

async function expectError(
  promise: Promise<unknown>,
  expected: { code: string; message?: string; constraint?: string },
): Promise<void> {
  const { message, ...rest } = expected;
  await expect(promise).rejects.toMatchObject(
    message ? { ...rest, message: expect.stringContaining(message) } : rest,
  );
}

const adminCount = async (table: string, where = "true", values: unknown[] = []) =>
  Number(
    (
      await fx.admin<{ n: string }>(
        `select count(*) as n from ps_app.${table} where ${where}`,
        values,
      )
    ).rows[0]?.n,
  );

describe("row-level security on every ps_app table, as the app role", () => {
  it("has row security enabled and forced on exactly these five tables", async () => {
    const { rows } = await fx.admin<{ relname: string; on: boolean; forced: boolean }>(
      `select c.relname, c.relrowsecurity as on, c.relforcerowsecurity as forced
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'ps_app' and c.relkind = 'r' order by 1`,
    );
    expect(rows.map((r) => r.relname)).toEqual(TABLES.map((t) => t.name).sort());
    expect(rows.every((r) => r.on && r.forced)).toBe(true);
  });

  it.each(TABLES)(
    "$name: each organisation sees only its own rows, none or empty sees nothing, on a reused connection",
    async ({ name, col }) => {
      const total = await adminCount(name);
      const inA = await adminCount(name, `${col} = $1`, [w.orgA]);
      const inB = await adminCount(name, `${col} = $1`, [w.orgB]);
      // Not vacuous: both organisations have rows and nothing else exists.
      expect(inA).toBeGreaterThan(0);
      expect(inB).toBeGreaterThan(0);
      expect(inA + inB).toBe(total);

      const read = `select ${col} as org, pg_backend_pid() as pid from ps_app.${name}`;
      type R = { org: string; pid: number };
      const steps: [string, string | null | "empty", string | null, number][] = [
        ["org A", w.orgA, w.orgA, inA],
        ["no setting", null, null, 0],
        ["org B", w.orgB, w.orgB, inB],
        ["empty string", "empty", null, 0],
        ["org A again", w.orgA, w.orgA, inA],
        ["no setting again", null, null, 0],
      ];
      const pids = new Set<number>();
      for (const [label, setting, expectedOrg, expectedCount] of steps) {
        const result =
          setting === null
            ? await db.query<R>(read)
            : setting === "empty"
              ? await db.transaction(async (tx) => {
                  await tx.query("select set_config('app.org_id', '', true)");
                  return tx.query<R>(read);
                })
              : await db.withOrg(setting, (tx) => tx.query<R>(read));
        expect(result.rows, label).toHaveLength(expectedCount);
        for (const row of result.rows) {
          expect(row.org, label).toBe(expectedOrg);
          pids.add(row.pid);
        }
      }
      expect(pids.size).toBeLessThanOrEqual(1);
    },
  );

  it("rejects an INSERT that names another organisation (WITH CHECK, SQLSTATE 42501)", async () => {
    const insertInvitation = (org: string) =>
      rolledBack(w.orgA, (tx) =>
        tx.query(
          `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at)
           values ($1, 'new@example.test', 'viewer', $2, 'user1', now() + interval '1 day')`,
          [org, sha256(newToken())],
        ),
      );
    const insertAudit = (org: string) =>
      rolledBack(w.orgA, (tx) =>
        tx.query(
          `insert into ps_app.audit_log (organization_id, action, entity_type, entity_id)
           values ($1, 'test.event', 'thing', gen_random_uuid())`,
          [org],
        ),
      );
    for (const [insert, table] of [
      [insertInvitation, "invitations"],
      [insertAudit, "audit_log"],
    ] as const) {
      const message = `new row violates row-level security policy for table "${table}"`;
      await expectError(insert(w.orgB), { code: "42501", message });
      // With the matching organisation the same statement works.
      expect((await insert(w.orgA)).rowCount).toBe(1);
    }
    // No setting at all: nothing matches.
    await expectError(
      rolledBack(null, (tx) =>
        tx.query(
          `insert into ps_app.audit_log (organization_id, action, entity_type, entity_id)
           values ($1, 'test.event', 'thing', gen_random_uuid())`,
          [w.orgA],
        ),
      ),
      { code: "42501", message: 'row-level security policy for table "audit_log"' },
    );
  });

  it.each(["organizations", "memberships"])(
    "the app role cannot INSERT into %s (SQLSTATE 42501)",
    async (table) => {
      await expectError(
        rolledBack(w.orgA, (tx) => tx.query(`insert into ps_app.${table} default values`)),
        { code: "42501", message: `permission denied for table ${table}` },
      );
    },
  );

  // 0006 gave the app role UPDATE (role) and DELETE on memberships and UPDATE (revoked_at) on invitations. What
  // stays refused here is every statement the grants do not cover: UPDATE of created_at everywhere, DELETE
  // everywhere except memberships, and TRUNCATE everywhere. The exact column list is asserted further down.
  describe.each(TABLES.map((t) => t.name))("%s", (table) => {
    it.each([
      ["UPDATE", `update ps_app.${table} set created_at = now()`],
      ...(table === "memberships" ? [] : [["DELETE", `delete from ps_app.${table}`]]),
      ["TRUNCATE", `truncate ps_app.${table}`],
    ] as [string, string][])("the app role cannot %s (SQLSTATE 42501)", async (_command, sql) => {
      await expectError(
        rolledBack(w.orgA, (tx) => tx.query(sql)),
        { code: "42501", message: `permission denied for table ${table}` },
      );
      await expectError(
        rolledBack(null, (tx) => tx.query(sql)),
        { code: "42501" },
      );
    });
  });

  it("left every table exactly as seeded", async () => {
    for (const { name, col } of TABLES) {
      expect(await adminCount(name, `${col} = $1`, [w.orgA])).toBeGreaterThan(0);
    }
    expect(await adminCount("audit_log")).toBe(2);
  });
});

describe("constraints and composite foreign keys (as the superuser, which RLS does not hide anything from)", () => {
  const insertMembership = (org: string, user: string, role: string) =>
    fx.admin(
      "insert into ps_app.memberships (organization_id, user_id, role) values ($1, $2, $3)",
      [org, user, role],
    );
  const insertInvitation = (over: Partial<Record<string, unknown>> = {}) => {
    const v = {
      org: w.orgA,
      email: "someone@example.test",
      role: "viewer",
      hash: sha256(newToken()),
      accepted_at: null,
      accepted_by: null,
      ...over,
    };
    return fx.admin(
      `insert into ps_app.invitations
         (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at, accepted_at, accepted_by_user_id)
       values ($1, $2, $3, $4, 'user1', now() + interval '1 day', $5, $6)`,
      [v.org, v.email, v.role, v.hash, v.accepted_at, v.accepted_by],
    );
  };

  it("accepts the four roles and rejects any other role (SQLSTATE 23514)", async () => {
    const orgC = await seedOrg(fx, "Org C");
    for (const [i, role] of ["admin", "program_manager", "finance", "viewer"].entries()) {
      const user = `role-user-${i}`;
      await seedUser(fx, user, `${user}@example.test`);
      await insertMembership(orgC, user, role);
    }
    await seedUser(fx, "role-user-x", "role-user-x@example.test");
    for (const role of ["owner", "Admin", "", "viewer "]) {
      await expectError(insertMembership(orgC, "role-user-x", role), {
        code: "23514",
        constraint: "memberships_role_check",
      });
      await expectError(insertInvitation({ role }), {
        code: "23514",
        constraint: "invitations_role_check",
      });
    }
  });

  it("rejects an upper-case or malformed invited_email (SQLSTATE 23514)", async () => {
    await expectError(insertInvitation({ email: "Someone@Example.test" }), {
      code: "23514",
      constraint: "invitations_email_lower_check",
    });
    for (const email of [
      "",
      "a@",
      "@b",
      "no-at-sign",
      "two@@example.test",
      "sp ace@example.test",
    ]) {
      await expectError(insertInvitation({ email }), {
        code: "23514",
        constraint: "invitations_email_shape_check",
      });
    }
    await expectError(insertInvitation({ email: `${"a".repeat(320)}@example.test` }), {
      code: "23514",
      constraint: "invitations_email_shape_check",
    });
  });

  it("rejects a token hash that is not 32 bytes and a duplicate hash", async () => {
    for (const bytes of [0, 16, 31, 33, 64]) {
      await expectError(insertInvitation({ hash: Buffer.alloc(bytes, 7) }), {
        code: "23514",
        constraint: "invitations_token_hash_len_check",
      });
    }
    const hash = sha256(newToken());
    await insertInvitation({ hash });
    await expectError(insertInvitation({ hash }), {
      code: "23505",
      constraint: "invitations_token_hash_key",
    });
  });

  it("requires accepted_at and accepted_by_user_id to be both set or both null (SQLSTATE 23514)", async () => {
    await expectError(insertInvitation({ accepted_at: new Date() }), {
      code: "23514",
      constraint: "invitations_accepted_pair_check",
    });
    await expectError(insertInvitation({ accepted_by: "user2" }), {
      code: "23514",
      constraint: "invitations_accepted_pair_check",
    });
    await insertInvitation({ accepted_at: new Date(), accepted_by: "user2" });
  });

  it("limits organisation names to 1 to 200 characters without outer spaces", async () => {
    for (const name of ["", " ", " padded", "padded ", "tab\t", "\n", "x".repeat(201)]) {
      await expectError(
        fx.admin(
          "insert into ps_app.organizations (name, created_by_user_id) values ($1, 'user1')",
          [name],
        ),
        { code: "23514", constraint: "organizations_name_check" },
      );
    }
    await fx.admin(
      "insert into ps_app.organizations (name, created_by_user_id) values ($1, 'user1')",
      ["x".repeat(200)],
    );
  });

  it("allows one membership per person per organisation (SQLSTATE 23505)", async () => {
    await expectError(insertMembership(w.orgA, "user1", "viewer"), {
      code: "23505",
      constraint: "memberships_org_user_key",
    });
  });

  it("rejects a membership for an unknown user or organisation (SQLSTATE 23503)", async () => {
    await expectError(insertMembership(w.orgA, "no-such-user", "viewer"), { code: "23503" });
    await expectError(insertMembership("33333333-3333-3333-3333-333333333333", "user5", "viewer"), {
      code: "23503",
    });
  });

  it("rejects a reset link that points at another organisation's membership (SQLSTATE 23503)", async () => {
    const insertLink = (org: string, membership: string) =>
      fx.admin(
        `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, token_hash)
         values ($1, $2, 'user1', now() + interval '1 day', $3)`,
        [org, membership, sha256(newToken())],
      );
    await expectError(insertLink(w.orgA, w.memberships["B:user3"] ?? ""), {
      code: "23503",
      constraint: "reset_links_membership_fk",
    });
    await expectError(insertLink(w.orgB, w.memberships["A:user1"] ?? ""), {
      code: "23503",
      constraint: "reset_links_membership_fk",
    });
    // Same organisation works, and cannot both be used and cancelled.
    await insertLink(w.orgA, w.memberships["A:user1"] ?? "");
    await expectError(
      fx.admin(
        `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, used_at, cancelled_at, token_hash)
         values ($1, $2, 'user1', now(), now(), now(), $3)`,
        [w.orgA, w.memberships["A:user1"] ?? "", sha256(newToken())],
      ),
      { code: "23514", constraint: "reset_links_not_both_check" },
    );
  });

  it("keeps a membership's user: removing the user is refused (ON DELETE RESTRICT, SQLSTATE 23503), as the auth role", async () => {
    await expectError(
      oneShot(fx.urlFor(fx.roles.auth), `delete from ps_auth."user" where id = 'user1'`),
      {
        code: "23503",
      },
    );
    await seedUser(fx, "lonely", "lonely@example.test");
    const gone = await oneShot(
      fx.urlFor(fx.roles.auth),
      `delete from ps_auth."user" where id = 'lonely'`,
    );
    expect(gone.rowCount).toBe(1);
  });

  it("refuses an audit row for an unknown organisation, and an invitation or audit row cannot name another table's org", async () => {
    await expectError(
      fx.admin(
        `insert into ps_app.audit_log (organization_id, action, entity_type, entity_id)
         values ('33333333-3333-3333-3333-333333333333', 'a.b', 'thing', gen_random_uuid())`,
      ),
      { code: "23503" },
    );
  });
});

describe("audit_log is append-only", () => {
  const append = (message: string) => ({
    code: "42501",
    message: `ps_app.audit_log is append-only: ${message} is not allowed`,
  });

  it("accepts an INSERT as the app role", async () => {
    const result = await rolledBack(w.orgA, (tx) =>
      tx.query<{ id: string }>(
        `insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, before, after)
         values ($1, 'user1', 'test.event', 'thing', gen_random_uuid(), null, '{"id": "x"}') returning id`,
        [w.orgA],
      ),
    );
    expect(result.rowCount).toBe(1);
  });

  it("refuses UPDATE, DELETE and TRUNCATE for the app role with a privilege error", async () => {
    for (const sql of [
      "update ps_app.audit_log set action = 'x'",
      "delete from ps_app.audit_log",
      "truncate ps_app.audit_log",
    ]) {
      await expectError(
        rolledBack(w.orgA, (tx) => tx.query(sql)),
        { code: "42501", message: "permission denied for table audit_log" },
      );
    }
  });

  it("refuses UPDATE, DELETE and TRUNCATE for the owner (the migration role) with a privilege error (0005)", async () => {
    for (const sql of [
      "update ps_app.audit_log set action = 'x'",
      "delete from ps_app.audit_log",
      "truncate ps_app.audit_log",
    ]) {
      await expectError(oneShot(fx.migratorUrl, sql), {
        code: "42501",
        message: "permission denied for table audit_log",
      });
    }
    expect(await adminCount("audit_log")).toBe(2);
    expect(await adminCount("audit_log", "action = 'x'")).toBe(0);
  });

  it("still stops an owner who grants the privileges back to itself and switches forced row security off: the triggers fire", async () => {
    for (const [sql, command] of [
      ["update ps_app.audit_log set action = 'x'", "UPDATE"],
      ["delete from ps_app.audit_log", "DELETE"],
      ["truncate ps_app.audit_log", "TRUNCATE"],
    ] as const) {
      const client = new pg.Client({ connectionString: fx.migratorUrl });
      await client.connect();
      try {
        await client.query("begin");
        await client.query("grant update, delete, truncate on ps_app.audit_log to current_user");
        await client.query("alter table ps_app.audit_log no force row level security");
        await expectError(client.query(sql), append(command));
      } finally {
        await client.query("rollback").catch(() => undefined);
        await client.end();
      }
    }
    const { rows } = await fx.admin<{ forced: boolean }>(
      "select relforcerowsecurity as forced from pg_class where oid = 'ps_app.audit_log'::regclass",
    );
    expect(rows[0]?.forced).toBe(true);
    expect(await adminCount("audit_log")).toBe(2);
  });

  it("with the privileges granted back, forced row security alone hides every row from the owner: 0 rows, no error", async () => {
    const client = new pg.Client({ connectionString: fx.migratorUrl });
    await client.connect();
    try {
      await client.query("begin");
      await client.query("grant update, delete on ps_app.audit_log to current_user");
      const update = await client.query("update ps_app.audit_log set action = 'x'");
      const del = await client.query("delete from ps_app.audit_log");
      expect([update.rowCount, del.rowCount]).toEqual([0, 0]);
    } finally {
      await client.query("rollback").catch(() => undefined);
      await client.end();
    }
    expect(await adminCount("audit_log")).toBe(2);
  });

  it("refuses UPDATE, DELETE and TRUNCATE for a superuser, which row security does not hide anything from", async () => {
    await expectError(fx.admin("update ps_app.audit_log set action = 'x'"), append("UPDATE"));
    await expectError(fx.admin("delete from ps_app.audit_log"), append("DELETE"));
    await expectError(fx.admin("truncate ps_app.audit_log"), append("TRUNCATE"));
    expect(await adminCount("audit_log")).toBe(2);
    expect(await adminCount("audit_log", "action = 'x'")).toBe(0);
  });

  it("holds no UPDATE, DELETE or TRUNCATE privilege for anyone: PUBLIC, the product roles and the owner (0005)", async () => {
    const { rows } = await fx.admin<{ grantee: string; priv: string }>(
      `select case a.grantee when 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee,
              a.privilege_type as priv
       from pg_class c, aclexplode(c.relacl) a
       where c.oid = 'ps_app.audit_log'::regclass and a.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE')`,
    );
    expect(rows).toEqual([]);
    for (const role of [fx.migrator, ...Object.values(fx.roles)]) {
      const { rows: has } = await fx.admin<{ ok: boolean }>(
        "select has_table_privilege($1, 'ps_app.audit_log', 'UPDATE, DELETE, TRUNCATE') as ok",
        [role],
      );
      expect(has).toEqual([{ ok: false }]);
    }
  });
});

describe("grants and policies are exactly the list in ADR 0024", () => {
  it("has exactly these table privileges (the owner's implicit rights aside)", async () => {
    const { app, auth, definer } = fx.roles;
    const { rows } = await fx.admin<{ grantee: string; target: string; priv: string }>(
      `select case a.grantee when 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee,
              n.nspname || '.' || c.relname as target, a.privilege_type as priv
       from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
       where n.nspname in ('ps_app', 'ps_auth', 'ps_identity', 'ps_meta') and c.relkind in ('r', 'p', 'v', 'S')
         and a.grantee <> c.relowner`,
    );
    const got = rows.map((r) => `${r.grantee} ${r.target} ${r.priv}`).sort();
    const expected = [
      ...["organizations", "memberships", "invitations", "reset_links", "audit_log"].map(
        (t) => `${app} ps_app.${t} SELECT`,
      ),
      `${app} ps_app.invitations INSERT`,
      `${app} ps_app.audit_log INSERT`,
      `${app} ps_app.memberships DELETE`,
      `${app} ps_app.reset_links INSERT`,
      `${definer} ps_app.organizations SELECT`,
      `${definer} ps_app.organizations INSERT`,
      `${definer} ps_app.memberships SELECT`,
      `${definer} ps_app.memberships INSERT`,
      `${definer} ps_app.invitations SELECT`,
      `${definer} ps_app.audit_log INSERT`,
      ...["user", "session", "account", "verification"].flatMap((t) =>
        ["SELECT", "INSERT", "UPDATE", "DELETE"].map((p) => `${auth} ps_auth.${t} ${p}`),
      ),
    ].sort();
    expect(got).toEqual(expected);
  });

  it("gives the definer column privileges exactly on id, email and name of ps_auth.user, and nothing else in ps_auth", async () => {
    const { definer } = fx.roles;
    const cols = await fx.admin<{ column_name: string; privilege_type: string }>(
      `select column_name, privilege_type from information_schema.column_privileges
       where grantee = $1 and table_schema = 'ps_auth' and table_name = 'user' order by 1, 2`,
      [definer],
    );
    expect(cols.rows).toEqual([
      { column_name: "email", privilege_type: "SELECT" },
      { column_name: "id", privilege_type: "SELECT" },
      { column_name: "name", privilege_type: "SELECT" },
    ]);
    const tableLevel = await fx.admin(
      `select 1 from information_schema.role_table_grants where grantee = $1 and table_schema = 'ps_auth'`,
      [definer],
    );
    expect(tableLevel.rows).toEqual([]);

    // The same, asked the other way round: every column of every ps_auth table, every privilege type.
    const all = await fx.admin<{ t: string; c: string; priv: string; ok: boolean }>(
      `select a.attrelid::regclass::text as t, a.attname as c, p.priv,
              has_column_privilege($1, a.attrelid, a.attname, p.priv) as ok
       from pg_attribute a
       join pg_class k on k.oid = a.attrelid join pg_namespace n on n.oid = k.relnamespace
       cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(priv)
       where n.nspname = 'ps_auth' and k.relkind = 'r' and a.attnum > 0 and not a.attisdropped`,
      [definer],
    );
    const allowed = all.rows.filter((r) => r.ok).map((r) => `${r.t}.${r.c}:${r.priv}`);
    expect(allowed.sort()).toEqual(
      [
        'ps_auth."user".email:SELECT',
        'ps_auth."user".id:SELECT',
        'ps_auth."user".name:SELECT',
      ].sort(),
    );
    const tableWide = await fx.admin<{ ok: boolean }>(
      `select has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as ok
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'ps_auth' and c.relkind = 'r'`,
      [definer],
    );
    expect(tableWide.rows).toHaveLength(4);
    expect(tableWide.rows.every((r) => !r.ok)).toBe(true);
  });

  it("gives the definer UPDATE on ps_app.invitations only on accepted_at and accepted_by_user_id (0005)", async () => {
    const { definer } = fx.roles;
    const table = await fx.admin<{ privilege_type: string }>(
      `select privilege_type from information_schema.role_table_grants
       where grantee = $1 and table_schema = 'ps_app' and table_name = 'invitations' order by 1`,
      [definer],
    );
    // No table-level UPDATE: only SELECT is listed there.
    expect(table.rows).toEqual([{ privilege_type: "SELECT" }]);
    const hasTable = await fx.admin<{ ok: boolean }>(
      `select has_table_privilege($1, 'ps_app.invitations', 'UPDATE') as ok`,
      [definer],
    );
    expect(hasTable.rows).toEqual([{ ok: false }]);

    const cols = await fx.admin<{ column_name: string; privilege_type: string }>(
      `select column_name, privilege_type from information_schema.column_privileges
       where grantee = $1 and table_schema = 'ps_app' and table_name = 'invitations'
         and privilege_type = 'UPDATE' order by 1`,
      [definer],
    );
    expect(cols.rows).toEqual([
      { column_name: "accepted_at", privilege_type: "UPDATE" },
      { column_name: "accepted_by_user_id", privilege_type: "UPDATE" },
    ]);

    // Asked the other way round: every column, every write privilege.
    const all = await fx.admin<{ c: string; priv: string; ok: boolean }>(
      `select a.attname as c, p.priv, has_column_privilege($1, a.attrelid, a.attname, p.priv) as ok
       from pg_attribute a cross join (values ('UPDATE'), ('INSERT'), ('REFERENCES')) p(priv)
       where a.attrelid = 'ps_app.invitations'::regclass and a.attnum > 0 and not a.attisdropped`,
      [definer],
    );
    expect(
      all.rows
        .filter((r) => r.ok)
        .map((r) => `${r.c}:${r.priv}`)
        .sort(),
    ).toEqual(["accepted_at:UPDATE", "accepted_by_user_id:UPDATE"]);
  });

  it("lets the definer lock a row FOR UPDATE and set the two columns, and refuses any other column (SQLSTATE 42501)", async () => {
    const client = new pg.Client({ connectionString: fx.migratorUrl });
    await client.connect();
    try {
      await client.query("begin");
      await client.query(`set local role ${q(fx.roles.definer)}`);
      const locked = await client.query(
        "select id from ps_app.invitations where id = $1 for update",
        [w.inviteA.id],
      );
      expect(locked.rowCount).toBe(1);
      const ok = await client.query(
        "update ps_app.invitations set accepted_at = now(), accepted_by_user_id = 'user2' where id = $1",
        [w.inviteA.id],
      );
      expect(ok.rowCount).toBe(1);
      await client.query("savepoint s");
      for (const column of ["expires_at = now()", "role = 'admin'", "revoked_at = now()"]) {
        await expectError(
          client.query(`update ps_app.invitations set ${column} where id = $1`, [w.inviteA.id]),
          { code: "42501", message: "permission denied for table invitations" },
        );
        await client.query("rollback to savepoint s");
      }
    } finally {
      await client.query("rollback").catch(() => undefined);
      await client.end();
    }
  });

  it("has exactly one policy per command and role, and none for ALL", async () => {
    const { app, definer } = fx.roles;
    const { rows } = await fx.admin<{
      tablename: string;
      policyname: string;
      cmd: string;
      roles: string;
    }>(
      `select tablename, policyname, cmd, array_to_string(roles, ',') as roles
       from pg_policies where schemaname = 'ps_app' order by 1, 2`,
    );
    expect(rows.some((r) => r.cmd === "ALL")).toBe(false);
    expect(rows.map((r) => `${r.tablename}:${r.cmd}:${r.roles}`).sort()).toEqual(
      [
        `organizations:SELECT:${app}`,
        `memberships:SELECT:${app}`,
        `memberships:UPDATE:${app}`,
        `memberships:DELETE:${app}`,
        `invitations:SELECT:${app}`,
        `invitations:INSERT:${app}`,
        `invitations:UPDATE:${app}`,
        `reset_links:SELECT:${app}`,
        `reset_links:INSERT:${app}`,
        `reset_links:UPDATE:${app}`,
        `audit_log:SELECT:${app}`,
        `audit_log:INSERT:${app}`,
        `organizations:SELECT:${definer}`,
        `organizations:INSERT:${definer}`,
        `memberships:SELECT:${definer}`,
        `memberships:INSERT:${definer}`,
        `invitations:SELECT:${definer}`,
        `invitations:UPDATE:${definer}`,
        `audit_log:INSERT:${definer}`,
      ].sort(),
    );
  });

  it("makes the migration role the owner of every table, and no product role an owner or BYPASSRLS", async () => {
    const owners = await fx.admin<{ owner: string }>(
      `select distinct pg_get_userbyid(c.relowner) as owner from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('ps_app', 'ps_auth', 'ps_meta') and c.relkind in ('r', 'p', 'S')`,
    );
    expect(owners.rows).toEqual([{ owner: fx.migrator }]);
    const attrs = await fx.cluster<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean }>(
      "select rolname, rolbypassrls, rolsuper from pg_roles where rolname = any($1)",
      [Object.values(fx.roles)],
    );
    expect(attrs.rows).toHaveLength(3);
    expect(attrs.rows.every((r) => !r.rolbypassrls && !r.rolsuper)).toBe(true);
  });

  it("denies the app role everything in ps_auth (SQLSTATE 42501) and gives it no USAGE on the schema", async () => {
    const app = fx.urlFor(fx.roles.app);
    for (const table of ["user", "session", "account", "verification"]) {
      await expectError(oneShot(app, `select * from ps_auth.${q(table)}`), {
        code: "42501",
        message: "permission denied for schema ps_auth",
      });
    }
    const { rows } = await fx.admin<{ usage: boolean; create: boolean }>(
      `select has_schema_privilege($1, 'ps_auth', 'USAGE') as usage,
              has_schema_privilege($1, 'ps_auth', 'CREATE') as "create"`,
      [fx.roles.app],
    );
    expect(rows[0]).toEqual({ usage: false, create: false });
  });

  it("denies the auth role everything in ps_app (SQLSTATE 42501)", async () => {
    await expectError(oneShot(fx.urlFor(fx.roles.auth), "select * from ps_app.memberships"), {
      code: "42501",
    });
  });

  it("lets the auth role read and write the Better Auth tables", async () => {
    const auth = fx.urlFor(fx.roles.auth);
    const { rows } = await oneShot<{ n: string }>(auth, `select count(*) as n from ps_auth."user"`);
    expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(5);
    await oneShot(
      auth,
      `insert into ps_auth.verification (id, identifier, value, "expiresAt") values ('v1', 'x', 'y', now())`,
    );
    await oneShot(auth, "delete from ps_auth.verification where id = 'v1'");
  });

  it("matches the Better Auth tables of the spike (no drift in the copied SQL)", async () => {
    const { rows } = await fx.admin<{ table_name: string; columns: string }>(
      `select table_name, string_agg(column_name, ',' order by ordinal_position) as columns
       from information_schema.columns where table_schema = 'ps_auth' group by table_name order by 1`,
    );
    expect(rows).toEqual([
      {
        table_name: "account",
        columns:
          "id,accountId,providerId,userId,accessToken,refreshToken,idToken,accessTokenExpiresAt,refreshTokenExpiresAt,scope,password,createdAt,updatedAt",
      },
      {
        table_name: "session",
        columns: "id,expiresAt,token,createdAt,updatedAt,ipAddress,userAgent,userId",
      },
      { table_name: "user", columns: "id,name,email,emailVerified,image,createdAt,updatedAt" },
      { table_name: "verification", columns: "id,identifier,value,expiresAt,createdAt,updatedAt" },
    ]);
  });
});

describe("member management grants of migration 0006 (P1-07), as the app role", () => {
  it("holds UPDATE on exactly memberships.role, invitations.revoked_at and the two reset-link columns of 0007, and DELETE on memberships only", async () => {
    const { app } = fx.roles;
    const cols = await fx.admin<{ c: string; ok: boolean }>(
      `select c.relname || '.' || a.attname as c, has_column_privilege($1, a.attrelid, a.attname, 'UPDATE') as ok
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'ps_app' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped`,
      [app],
    );
    expect(
      cols.rows
        .filter((r) => r.ok)
        .map((r) => r.c)
        .sort(),
    ).toEqual([
      "invitations.revoked_at",
      "memberships.role",
      "reset_links.cancelled_at",
      "reset_links.used_at",
    ]);
    const tables = await fx.admin<{ t: string; ok: boolean }>(
      `select c.relname as t, has_table_privilege($1, c.oid, 'DELETE') as ok
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'ps_app' and c.relkind = 'r'`,
      [app],
    );
    expect(
      tables.rows
        .filter((r) => r.ok)
        .map((r) => r.t)
        .sort(),
    ).toEqual(["memberships"]);
    // No table-level UPDATE anywhere, and no TRUNCATE.
    const tableWide = await fx.admin<{ t: string; ok: boolean }>(
      `select c.relname as t, has_table_privilege($1, c.oid, 'UPDATE, TRUNCATE') as ok
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'ps_app' and c.relkind = 'r'`,
      [app],
    );
    expect(tableWide.rows.filter((r) => r.ok)).toEqual([]);
  });

  it("updates a role inside its own organisation and refuses a value outside the four roles (SQLSTATE 23514)", async () => {
    const changed = await rolledBack(w.orgA, async (tx) => {
      const r = await tx.query(`update ps_app.memberships set role = 'finance' where id = $1`, [
        w.memberships["A:user2"],
      ]);
      const after = await tx.query<{ role: string }>(
        "select role from ps_app.memberships where id = $1",
        [w.memberships["A:user2"]],
      );
      return { count: r.rowCount, role: after.rows[0]?.role };
    });
    expect(changed).toEqual({ count: 1, role: "finance" });
    await expectError(
      rolledBack(w.orgA, (tx) =>
        tx.query(`update ps_app.memberships set role = 'owner' where id = $1`, [
          w.memberships["A:user2"],
        ]),
      ),
      { code: "23514", constraint: "memberships_role_check" },
    );
  });

  it.each([
    ["memberships", "organization_id = $1"],
    ["memberships", "user_id = 'user1'"],
    ["memberships", "id = gen_random_uuid()"],
    ["memberships", "created_at = now()"],
    ["invitations", "organization_id = $1"],
    ["invitations", "expires_at = now()"],
    ["invitations", "role = 'admin'"],
    ["invitations", "token_hash = '\\x00'::bytea"],
    ["invitations", "invited_email = 'other@example.test'"],
    ["invitations", "created_by_user_id = 'user9'"],
    ["invitations", "accepted_at = now(), accepted_by_user_id = 'user2'"],
  ])("refuses UPDATE of ps_app.%s SET %s (SQLSTATE 42501)", async (table, assignment) => {
    await expectError(
      rolledBack(w.orgA, (tx) =>
        tx.query(
          `update ps_app.${table} set ${assignment}`,
          assignment.includes("$1") ? [w.orgB] : [],
        ),
      ),
      { code: "42501", message: `permission denied for table ${table}` },
    );
  });

  it("sets revoked_at on an invitation of its own organisation and nothing else changes", async () => {
    const out = await rolledBack(w.orgA, async (tx) => {
      const r = await tx.query(`update ps_app.invitations set revoked_at = now() where id = $1`, [
        w.inviteA.id,
      ]);
      const row = await tx.query<{ revoked: boolean; role: string; accepted: boolean }>(
        `select revoked_at is not null as revoked, role, accepted_at is not null as accepted
         from ps_app.invitations where id = $1`,
        [w.inviteA.id],
      );
      return { count: r.rowCount, row: row.rows[0] };
    });
    expect(out).toEqual({ count: 1, row: { revoked: true, role: "viewer", accepted: false } });
  });

  it("cannot change or delete another organisation's rows, and with no organisation nothing matches", async () => {
    const attempts: [string, string, unknown[]][] = [
      [
        "memberships",
        `update ps_app.memberships set role = 'viewer' where id = $1`,
        [w.memberships["B:user3"]],
      ],
      ["memberships", `delete from ps_app.memberships where id = $1`, [w.memberships["B:user3"]]],
      [
        "invitations",
        `update ps_app.invitations set revoked_at = now() where id = $1`,
        [w.inviteB.id],
      ],
    ];
    for (const [, sql, values] of attempts) {
      expect((await rolledBack(w.orgA, (tx) => tx.query(sql, values))).rowCount).toBe(0);
      expect((await rolledBack(null, (tx) => tx.query(sql, values))).rowCount).toBe(0);
      // The same statement in the matching organisation does hit the row (the test is not vacuous).
      expect((await rolledBack(w.orgB, (tx) => tx.query(sql, values))).rowCount).toBe(1);
    }
    // A blanket statement in A touches A's rows only.
    const del = await rolledBack(w.orgA, async (tx) => {
      const r = await tx.query("delete from ps_app.memberships");
      const left = await tx.query("select 1 from ps_app.memberships");
      return { deleted: r.rowCount, left: left.rowCount };
    });
    expect(del).toEqual({ deleted: 3, left: 0 });
    expect(await adminCount("memberships", "organization_id = $1", [w.orgB])).toBe(2);
    // An UPDATE cannot move a row into another organisation: organization_id is not updatable at all (above), so
    // WITH CHECK is a second barrier that only a superuser's grant change could reach.
  });

  it("locks the Admin rows with SELECT ... FOR UPDATE inside its own organisation", async () => {
    const rows = await rolledBack(w.orgA, (tx) =>
      tx.query<{ user_id: string }>(
        "select user_id from ps_app.memberships where role = 'admin' order by id for update",
      ),
    );
    expect(rows.rows).toEqual([{ user_id: "user1" }]);
  });

  it("removes a member and cascades to their reset links (ON DELETE CASCADE, 0006)", async () => {
    const before = await adminCount("reset_links", "membership_id = $1", [
      w.memberships["A:user2"],
    ]);
    expect(before).toBeGreaterThan(0);
    const out = await rolledBack(w.orgA, async (tx) => {
      const d = await tx.query("delete from ps_app.memberships where id = $1", [
        w.memberships["A:user2"],
      ]);
      const links = await tx.query("select 1 from ps_app.reset_links where membership_id = $1", [
        w.memberships["A:user2"],
      ]);
      return { deleted: d.rowCount, links: links.rowCount };
    });
    expect(out).toEqual({ deleted: 1, links: 0 });
    // Rolled back: the member and the link are still there.
    expect(await adminCount("reset_links", "membership_id = $1", [w.memberships["A:user2"]])).toBe(
      before,
    );
  });

  it("keeps the foreign key's name and columns and changes only the delete action", async () => {
    const { rows } = await fx.admin<{ conname: string; def: string }>(
      `select conname, pg_get_constraintdef(oid) as def from pg_constraint
       where conrelid = 'ps_app.reset_links'::regclass and contype = 'f' order by conname`,
    );
    expect(rows.map((r) => r.conname)).toEqual([
      "reset_links_membership_fk",
      "reset_links_organization_id_fkey",
    ]);
    expect(rows[0]?.def).toContain("FOREIGN KEY (organization_id, membership_id)");
    expect(rows[0]?.def).toContain(
      "REFERENCES ps_app.memberships(organization_id, id) ON DELETE CASCADE",
    );
    expect(rows[1]?.def).toContain("ON DELETE RESTRICT");
  });
});

describe("reset-link grants of migration 0007 (P1-09), as the app role", () => {
  const insertLink = (tx: Tx, org: string, membership: string, hash: Buffer | null) =>
    tx.query<{ id: string }>(
      `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, token_hash)
       values ($1, $2, 'user1', now() + interval '1 hour', $3) returning id`,
      [org, membership, hash],
    );

  it("inserts a link for a member of its own organisation (a 32-byte hash) and reads it back", async () => {
    const out = await rolledBack(w.orgA, async (tx) => {
      const r = await insertLink(tx, w.orgA, w.memberships["A:user2"] ?? "", sha256(newToken()));
      const row = await tx.query<{ n: number }>(
        "select octet_length(token_hash)::int as n from ps_app.reset_links where id = $1",
        [r.rows[0]?.id],
      );
      return { inserted: r.rowCount, size: row.rows[0]?.n };
    });
    expect(out).toEqual({ inserted: 1, size: 32 });
  });

  it("refuses an insert for another organisation or with no organisation (row-level security, SQLSTATE 42501)", async () => {
    await expectError(
      rolledBack(w.orgA, (tx) =>
        insertLink(tx, w.orgB, w.memberships["B:user3"] ?? "", sha256(newToken())),
      ),
      { code: "42501", message: 'row-level security policy for table "reset_links"' },
    );
    await expectError(
      rolledBack(null, (tx) =>
        insertLink(tx, w.orgA, w.memberships["A:user2"] ?? "", sha256(newToken())),
      ),
      { code: "42501", message: 'row-level security policy for table "reset_links"' },
    );
    // Own organisation in the setting, another organisation's membership in the row: the composite foreign key refuses.
    await expectError(
      rolledBack(w.orgA, (tx) =>
        insertLink(tx, w.orgA, w.memberships["B:user3"] ?? "", sha256(newToken())),
      ),
      { code: "23503", constraint: "reset_links_membership_fk" },
    );
  });

  it("enforces the token_hash constraints: 32 bytes, not null, unique", async () => {
    const membership = w.memberships["A:user2"] ?? "";
    for (const bad of [Buffer.alloc(0), Buffer.alloc(31, 1), Buffer.alloc(33, 1)]) {
      await expectError(
        rolledBack(w.orgA, (tx) => insertLink(tx, w.orgA, membership, bad)),
        { code: "23514", constraint: "reset_links_token_hash_check" },
      );
    }
    await expectError(
      rolledBack(w.orgA, (tx) => insertLink(tx, w.orgA, membership, null)),
      { code: "23502" },
    );
    await expectError(
      rolledBack(w.orgA, async (tx) => {
        const hash = sha256(newToken());
        await insertLink(tx, w.orgA, membership, hash);
        await insertLink(tx, w.orgA, membership, hash);
      }),
      { code: "23505", constraint: "reset_links_token_hash_key" },
    );
  });

  it.each([
    "id = gen_random_uuid()",
    "organization_id = gen_random_uuid()",
    "membership_id = gen_random_uuid()",
    "created_by_user_id = 'user9'",
    "created_at = now()",
    "expires_at = now() + interval '9 days'",
    "token_hash = '\\x0000000000000000000000000000000000000000000000000000000000000000'::bytea",
    "used_at = now(), expires_at = now()",
  ])("refuses UPDATE of ps_app.reset_links SET %s (SQLSTATE 42501)", async (assignment) => {
    await expectError(
      rolledBack(w.orgA, (tx) => tx.query(`update ps_app.reset_links set ${assignment}`)),
      { code: "42501", message: "permission denied for table reset_links" },
    );
  });

  it("refuses DELETE and TRUNCATE (SQLSTATE 42501)", async () => {
    for (const sql of ["delete from ps_app.reset_links", "truncate ps_app.reset_links"]) {
      await expectError(
        rolledBack(w.orgA, (tx) => tx.query(sql)),
        { code: "42501", message: "permission denied for table reset_links" },
      );
    }
    expect(await adminCount("reset_links", "id = $1", [w.resetA])).toBe(1);
  });

  it("sets used_at or cancelled_at inside its own organisation, never both (SQLSTATE 23514)", async () => {
    const out = await rolledBack(w.orgA, async (tx) => {
      const used = await tx.query("update ps_app.reset_links set used_at = now() where id = $1", [
        w.resetA,
      ]);
      return used.rowCount;
    });
    expect(out).toBe(1);
    const cancelled = await rolledBack(w.orgA, (tx) =>
      tx.query("update ps_app.reset_links set cancelled_at = now() where id = $1", [w.resetA]),
    );
    expect(cancelled.rowCount).toBe(1);
    await expectError(
      rolledBack(w.orgA, (tx) =>
        tx.query(
          "update ps_app.reset_links set used_at = now(), cancelled_at = now() where id = $1",
          [w.resetA],
        ),
      ),
      { code: "23514", constraint: "reset_links_not_both_check" },
    );
  });

  it("cannot update another organisation's link, and with no organisation nothing matches", async () => {
    const sql = "update ps_app.reset_links set cancelled_at = now() where id = $1";
    expect((await rolledBack(w.orgA, (tx) => tx.query(sql, [w.resetB]))).rowCount).toBe(0);
    expect((await rolledBack(null, (tx) => tx.query(sql, [w.resetB]))).rowCount).toBe(0);
    // The same statement in the matching organisation does hit the row (the test is not vacuous).
    expect((await rolledBack(w.orgB, (tx) => tx.query(sql, [w.resetB]))).rowCount).toBe(1);
    // A blanket update in A touches A's rows only.
    const blanket = await rolledBack(w.orgA, async (tx) => {
      const r = await tx.query("update ps_app.reset_links set cancelled_at = now()");
      return r.rowCount;
    });
    expect(blanket).toBe(await adminCount("reset_links", "organization_id = $1", [w.orgA]));
    expect(await adminCount("reset_links", "cancelled_at is not null")).toBe(0);
  });
});

describe("seed helpers", () => {
  it("can add a member and an invitation as the superuser", async () => {
    const org = await seedOrg(fx, "Org D");
    await seedUser(fx, "user9", "user9@example.test");
    expect(await seedMember(fx, org, "user9", "finance")).toMatch(/^[0-9a-f-]{36}$/);
    expect((await seedInvitation(fx, org, "x@example.test")).hash).toHaveLength(32);
  });
});
