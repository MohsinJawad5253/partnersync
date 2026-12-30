// The identity functions through the PgBouncer twin (transaction pooling), as the app role (P1-03). They keep no
// session state, so they must behave the same as on a direct connection. Fails (never skips) when the pooler is down.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "./db.js";
import {
  ADMIN_URL,
  POOLER_PORT,
  createFixture,
  requireServices,
  type Fixture,
} from "./test-support/fixture.js";
import {
  seedInvitation,
  seedOrg,
  seedUser,
  seedWorld,
  sha256,
  type World,
} from "./test-support/identity.js";

let fx: Fixture;
let w: World;
let db: Db;

beforeAll(async () => {
  await requireServices({ pooler: true });
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  w = await seedWorld(fx);
  // Three clients over a small PgBouncer pool: backends are reused between statements and between callers.
  db = createDb({ connectionString: fx.urlFor(fx.roles.app, { pooled: true }), max: 3 });
});

afterAll(async () => {
  await db?.end();
  await fx?.dispose();
});

type Row = Record<string, unknown>;

describe("through the pooler", () => {
  it("is really pooled: PgBouncer's admin console lists this user and database as a client while the pool is open", async () => {
    await db.query("select 1");
    const url = new URL(ADMIN_URL);
    url.port = String(POOLER_PORT);
    url.pathname = "/pgbouncer";
    const admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    try {
      const clients = (await admin.query("SHOW CLIENTS")).rows as Row[];
      const mine = clients.filter((c) => c.user === fx.roles.app && c.database === fx.dbName);
      expect(mine.length).toBeGreaterThanOrEqual(1);
    } finally {
      await admin.end();
    }
  });

  it("list_my_memberships returns each user's own organisations, alternating callers on shared backends", async () => {
    for (let i = 0; i < 12; i += 1) {
      const user = ["user1", "user3", "user4", "user5"][i % 4] ?? "";
      const { rows } = await db.query<Row>("select * from ps_identity.list_my_memberships($1)", [
        user,
      ]);
      const expected = { user1: [w.orgA], user3: [w.orgB], user4: [w.orgA, w.orgB], user5: [] }[
        user
      ];
      expect(rows.map((r) => r.organization_id)).toEqual(expected);
    }
  });

  it("accept_invitation works inside and outside an explicit transaction, with no organisation set", async () => {
    const org = await seedOrg(fx, "Pooled Org");
    await seedUser(fx, "pooled-1", "pooled1@example.test");
    await seedUser(fx, "pooled-2", "pooled2@example.test");
    const one = await seedInvitation(fx, org, "pooled1@example.test", "finance");
    const two = await seedInvitation(fx, org, "pooled2@example.test", "viewer");

    const first = await db.query<Row>("select * from ps_identity.accept_invitation($1, $2)", [
      one.hash,
      "pooled-1",
    ]);
    expect(first.rows).toEqual([{ status: "accepted", organization_id: org, role: "finance" }]);

    const second = await db.transaction((tx) =>
      tx.query<Row>("select * from ps_identity.accept_invitation($1, $2)", [two.hash, "pooled-2"]),
    );
    expect(second.rows).toEqual([{ status: "accepted", organization_id: org, role: "viewer" }]);

    const again = await db.query<Row>("select * from ps_identity.accept_invitation($1, $2)", [
      one.hash,
      "pooled-1",
    ]);
    expect(again.rows[0]).toMatchObject({ status: "already_accepted" });
    const wrong = await db.query<Row>("select * from ps_identity.accept_invitation($1, $2)", [
      two.hash,
      "pooled-1",
    ]);
    expect(wrong.rows[0]).toMatchObject({ status: "email_mismatch" });
    const unknown = await db.query<Row>("select * from ps_identity.accept_invitation($1, $2)", [
      sha256("never issued"),
      "pooled-1",
    ]);
    expect(unknown.rows[0]).toMatchObject({ status: "not_found" });

    // The new memberships are visible through the functions, and the tenant tables stay closed without an organisation.
    const mine = await db.query<Row>("select * from ps_identity.list_my_memberships($1)", [
      "pooled-1",
    ]);
    expect(mine.rows).toEqual([
      { organization_id: org, organization_name: "Pooled Org", role: "finance" },
    ]);
    expect((await db.query("select * from ps_app.memberships")).rows).toEqual([]);
    expect(
      (await db.withOrg(org, (tx) => tx.query("select * from ps_app.memberships"))).rows,
    ).toHaveLength(2);
  });

  it("serialises 10 simultaneous accepts of one token across pooled clients: one accepted, nine already_accepted", async () => {
    const org = await seedOrg(fx, "Pooled race");
    await seedUser(fx, "pooled-racer", "pooledrace@example.test");
    const invite = await seedInvitation(fx, org, "pooledrace@example.test");
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        db.query<Row>("select * from ps_identity.accept_invitation($1, $2)", [
          invite.hash,
          "pooled-racer",
        ]),
      ),
    );
    const statuses = results.map((r) => r.rows[0]?.status);
    expect(statuses.filter((s) => s === "accepted")).toHaveLength(1);
    expect(statuses.filter((s) => s === "already_accepted")).toHaveLength(9);
    const count = await fx.admin<{ n: string }>(
      "select count(*) as n from ps_app.memberships where organization_id = $1",
      [org],
    );
    expect(count.rows[0]?.n).toBe("1");
  });

  it("keeps other organisations out: list_org_members and get_membership with foreign ids return nothing", async () => {
    expect(
      (await db.query("select * from ps_identity.list_org_members($1, $2)", ["user1", w.orgB]))
        .rows,
    ).toEqual([]);
    expect(
      (await db.query("select * from ps_identity.get_membership($1, $2)", ["user1", w.orgB])).rows,
    ).toEqual([]);
    const own = await db.query<Row>("select * from ps_identity.list_org_members($1, $2)", [
      "user1",
      w.orgA,
    ]);
    expect(own.rows.map((r) => r.user_id)).toEqual(["user1", "user2", "user4"]);
  });

  it("left no prepared statement on the backend this connection used", async () => {
    const { rows } = await db.query<{ n: string }>(
      "select count(*)::text as n from pg_prepared_statements",
    );
    expect(rows[0]?.n).toBe("0");
  });
});
