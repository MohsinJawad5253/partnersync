// The Better Auth pool (auth-database.ts) against a real database as the auth role, directly and through the PgBouncer
// twin: it works, it is the auth role (not the app role), and it never sends a named prepared statement (a named
// statement fails on another backend connection through a transaction pooler, SQLSTATE 26000).
import { Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthDatabase, type AuthDatabase } from "./auth-database.js";
import { createFixture, requireServices, type Fixture } from "./test-support/fixture.js";

let fx: Fixture;
const opened: AuthDatabase[] = [];

beforeAll(async () => {
  await requireServices({ pooler: true });
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
});

afterAll(async () => {
  await Promise.all(opened.map((database) => database.end()));
  await fx?.dispose();
});

function open(pooled: boolean, max = 5) {
  const database = createAuthDatabase({
    connectionString: fx.urlFor(fx.roles.auth, { pooled }),
    max,
  });
  opened.push(database);
  return { database, kysely: new Kysely<Record<string, never>>({ dialect: database.dialect }) };
}

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("createAuthDatabase %s", (_label, pooled) => {
  it("connects as the auth role and can read and write the Better Auth tables, not the tenant tables", async () => {
    const { kysely } = open(pooled);
    const who = await sql<{ me: string }>`select current_user as me`.execute(kysely);
    expect(who.rows[0]?.me).toBe(fx.roles.auth);
    const id = pooled ? "u-auth-db-pooled" : "u-auth-db-direct";
    await sql`insert into ps_auth."user" (id, name, email, "emailVerified") values (${id}, ${"n"}, ${`${id}@example.test`}, false)`.execute(
      kysely,
    );
    const rows = await sql<{ id: string }>`select id from ps_auth."user" where id = ${id}`.execute(
      kysely,
    );
    expect(rows.rows).toHaveLength(1);
    await expect(sql`select * from ps_app.organizations`.execute(kysely)).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("runs a transaction on one connection, and many parameterised queries at once, without a named statement", async () => {
    const { kysely } = open(pooled, 3);
    await kysely.transaction().execute(async (trx) => {
      await sql`select 1`.execute(trx);
      const { rows } = await sql<{
        n: number;
      }>`select count(*)::int as n from ps_auth."user"`.execute(trx);
      expect(rows[0]?.n).toBeGreaterThanOrEqual(0);
    });
    const answers = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        sql<{ v: number }>`select ${i}::int as v`.execute(kysely),
      ),
    );
    expect(answers.map((a) => a.rows[0]?.v)).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it("rolls a failed transaction back", async () => {
    const { kysely } = open(pooled);
    await expect(
      kysely.transaction().execute(async (trx) => {
        await sql`insert into ps_auth."user" (id, name, email, "emailVerified") values (${"u-rollback"}, ${"n"}, ${"rollback@example.test"}, false)`.execute(
          trx,
        );
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    const rows = await sql`select 1 from ps_auth."user" where id = ${"u-rollback"}`.execute(kysely);
    expect(rows.rows).toHaveLength(0);
  });
});
