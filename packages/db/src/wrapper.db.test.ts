import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "./db.js";
import { createFixture, type Fixture } from "./test-support/fixture.js";

const ORG_A = "11111111-1111-1111-1111-111111111111";
const ORG_B = "22222222-2222-2222-2222-222222222222";
const READ_ORG =
  "select NULLIF(current_setting('app.org_id', true), '')::uuid as org, pg_backend_pid() as pid";

let fx: Fixture;
let db: Db;

beforeAll(async () => {
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  await fx.admin(`
    create table public.probe (organization_id uuid not null, label text not null);
    alter table public.probe enable row level security;
    alter table public.probe force row level security;
    create policy probe_org on public.probe
      using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
    insert into public.probe values ('${ORG_A}', 'a'), ('${ORG_B}', 'b');
    grant select on public.probe to ${fx.roles.app};
  `);
  // One connection only, so every call below reuses the same backend (the reused-connection cases of ADR 0009).
  db = createDb({ connectionString: fx.urlFor(fx.roles.app), max: 1 });
});

afterAll(async () => {
  await db?.end();
  await fx?.dispose();
});

describe("withOrg against Postgres (direct)", () => {
  it("sets app.org_id for the transaction only, on a reused connection", async () => {
    const seen: { step: string; org: string | null; pid: number }[] = [];
    const note = (step: string, row?: { org: string | null; pid: number }) =>
      seen.push({ step, org: row?.org ?? null, pid: row?.pid ?? 0 });

    note(
      "org A",
      (await db.withOrg(ORG_A, (tx) => tx.query<{ org: string | null; pid: number }>(READ_ORG)))
        .rows[0],
    );
    note("no org", (await db.query<{ org: string | null; pid: number }>(READ_ORG)).rows[0]);
    note(
      "empty string",
      (
        await db.transaction(async (tx) => {
          await tx.query("select set_config('app.org_id', '', true)");
          return tx.query<{ org: string | null; pid: number }>(READ_ORG);
        })
      ).rows[0],
    );
    note(
      "after empty string",
      (await db.query<{ org: string | null; pid: number }>(READ_ORG)).rows[0],
    );
    note(
      "org B",
      (await db.withOrg(ORG_B, (tx) => tx.query<{ org: string | null; pid: number }>(READ_ORG)))
        .rows[0],
    );
    note("no org again", (await db.query<{ org: string | null; pid: number }>(READ_ORG)).rows[0]);

    expect(seen.map((s) => [s.step, s.org])).toEqual([
      ["org A", ORG_A],
      ["no org", null],
      ["empty string", null],
      ["after empty string", null],
      ["org B", ORG_B],
      ["no org again", null],
    ]);
    expect(new Set(seen.map((s) => s.pid)).size).toBe(1);
  });

  it("lets row-level security show each organization only its own rows", async () => {
    const rows = (org?: string) =>
      org
        ? db.withOrg(org, (tx) => tx.query<{ label: string }>("select label from public.probe"))
        : db.query<{ label: string }>("select label from public.probe");
    expect((await rows(ORG_A)).rows).toEqual([{ label: "a" }]);
    expect((await rows(ORG_B)).rows).toEqual([{ label: "b" }]);
    expect((await rows()).rows).toEqual([]);
  });

  it("leaves no setting after an error and rolls the work back", async () => {
    await expect(
      db.withOrg(ORG_A, async (tx) => {
        await tx.query("select 1");
        throw new Error("fails midway");
      }),
    ).rejects.toThrow("fails midway");
    expect((await db.query<{ org: string | null }>(READ_ORG)).rows[0]?.org).toBeNull();
  });

  it("rolls back and releases the connection when a statement fails", async () => {
    await expect(
      db.withOrg(ORG_A, (tx) => tx.query("select * from no_such_table")),
    ).rejects.toMatchObject({
      code: "42P01",
    });
    // max is 1: if the client had not been released this would hang until the timeout.
    expect((await db.query<{ one: number }>("select 1 as one")).rows[0]?.one).toBe(1);
  });

  it("rejects a query with a name before sending it", async () => {
    const before = await db.query<{ n: string }>(
      "select count(*)::text as n from pg_prepared_statements",
    );
    const named = { name: "my_stmt", text: "select 1" } as unknown as string;
    await expect(db.query(named)).rejects.toThrow(TypeError);
    await expect(db.withOrg(ORG_A, (tx) => tx.query(named))).rejects.toThrow(TypeError);
    const after = await db.query<{ n: string }>(
      "select count(*)::text as n from pg_prepared_statements",
    );
    expect(after.rows[0]?.n).toBe("0");
    expect(before.rows[0]?.n).toBe("0");
  });

  it("refuses a bad organization id without touching the database", async () => {
    await expect(db.withOrg("not-a-uuid", async () => 1)).rejects.toThrow("UUID");
  });
});
