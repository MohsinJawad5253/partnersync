// Strict pooler checks (P1-02). The twin is PgBouncer in transaction mode with max_prepared_statements = 0.
// Needs `docker compose up -d` and `node tools/db-dev/setup.mjs`. Everything is as the throwaway app role.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "./db.js";
import {
  ADMIN_URL,
  POOLER_PORT,
  createFixture,
  requireServices,
  type Fixture,
} from "./test-support/fixture.js";

const POOL_SIZE = 5;
const CLIENTS = 12;
const ORG_A = "11111111-1111-1111-1111-111111111111";
const ORG_B = "22222222-2222-2222-2222-222222222222";

let fx: Fixture;
let direct: string;
let pooled: string;

beforeAll(async () => {
  await requireServices({ pooler: true });
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  direct = fx.urlFor(fx.roles.app);
  pooled = fx.urlFor(fx.roles.app, { pooled: true });
});

afterAll(async () => {
  await fx?.dispose();
});

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

async function scalar<T>(client: pg.Client, text: string): Promise<T> {
  const result = await client.query(text);
  return Object.values(result.rows[0] as Record<string, unknown>)[0] as T;
}

describe("named prepared statements", () => {
  const sql = "select pg_backend_pid() as pid";

  it("work on a direct connection (so the failure below is the pooler's)", async () => {
    const client = await connect(direct);
    try {
      const name = `s_${randomBytes(4).toString("hex")}`;
      const first = await client.query({ name, text: sql });
      const second = await client.query({ name, text: sql });
      expect(second.rows[0]?.pid).toBe(first.rows[0]?.pid);
    } finally {
      await client.end();
    }
  });

  it("fail through the pooler with SQLSTATE 26000 when the next call lands on another backend", async () => {
    const name = `s_${randomBytes(4).toString("hex")}`;
    const client = await connect(pooled);
    const blockers: pg.Client[] = [];
    try {
      const first = await client.query({ name, text: sql });
      const prepared = first.rows[0]?.pid as number;
      // Hold the backend that holds the statement, so the client's next call is served by a different one.
      let holding = false;
      for (let i = 0; i < POOL_SIZE + 1 && !holding; i += 1) {
        const blocker = await connect(pooled);
        blockers.push(blocker);
        await blocker.query("begin");
        holding = (await scalar<number>(blocker, "select pg_backend_pid()")) === prepared;
      }
      expect(holding).toBe(true);
      await expect(client.query({ name, text: sql })).rejects.toMatchObject({ code: "26000" });
    } finally {
      await Promise.all(blockers.map((b) => b.end()));
      await client.end();
    }
  });
});

describe("authentication through the pooler", () => {
  // Observed: PgBouncer 1.26.2 answers a failed SCRAM login with 08P01 (protocol violation, "SASL authentication
  // failed"), where Postgres itself answers 28P01. Both are asserted so a change in either shows up.
  it("rejects a wrong password with SQLSTATE 08P01 (PgBouncer)", async () => {
    const url = fx.urlFor(fx.roles.app, { pooled: true, password: "not-the-password" });
    const client = new pg.Client({ connectionString: url });
    await expect(client.connect()).rejects.toMatchObject({
      code: "08P01",
      message: expect.stringContaining("SASL authentication failed"),
    });
    await client.end().catch(() => undefined);
  });

  it("rejects the same wrong password with SQLSTATE 28P01 on a direct connection", async () => {
    const url = fx.urlFor(fx.roles.app, { password: "not-the-password" });
    const client = new pg.Client({ connectionString: url });
    await expect(client.connect()).rejects.toMatchObject({ code: "28P01" });
    await client.end().catch(() => undefined);
  });

  it("accepts the right password", async () => {
    const client = await connect(pooled);
    expect(await scalar<number>(client, "select 1")).toBe(1);
    await client.end();
  });
});

describe("the traffic really goes through the pooler", () => {
  // PgBouncer's admin console (database `pgbouncer`, user postgres) lists the clients and pools it serves. The
  // console speaks only the simple query protocol, so these commands are sent as plain text with no values. This
  // connection lives in the test only; product code goes through createDb.
  async function adminShow(command: string): Promise<Record<string, unknown>[]> {
    const url = new URL(ADMIN_URL);
    url.port = String(POOLER_PORT);
    url.pathname = "/pgbouncer";
    const admin = await connect(url.toString());
    try {
      return (await admin.query(command)).rows;
    } finally {
      await admin.end();
    }
  }

  const mine = (rows: Record<string, unknown>[]) =>
    rows.filter((r) => r.user === fx.roles.app && r.database === fx.dbName);

  it("lists the throwaway user and database as a PgBouncer client and pool only while a pooled connection is open", async () => {
    // A direct connection with the same user and database does not appear in PgBouncer at all.
    const viaDirect = await connect(direct);
    try {
      await viaDirect.query("select 1");
      expect(mine(await adminShow("SHOW CLIENTS"))).toHaveLength(0);
      // Earlier tests in this file may have left an empty pool row for this user and database; it has no clients.
      const idle = mine(await adminShow("SHOW POOLS"));
      expect(idle.map((p) => Number(p.cl_active) + Number(p.cl_waiting))).toEqual(
        idle.map(() => 0),
      );

      const viaPooler = await connect(pooled);
      try {
        await viaPooler.query("select 1");
        const clients = mine(await adminShow("SHOW CLIENTS"));
        expect(clients).toHaveLength(1);
        expect(clients[0]).toMatchObject({ type: "C", user: fx.roles.app, database: fx.dbName });
        const pools = mine(await adminShow("SHOW POOLS"));
        expect(pools).toHaveLength(1);
        expect(pools[0]).toMatchObject({ pool_mode: "transaction" });
        expect(Number(pools[0]?.cl_active) + Number(pools[0]?.cl_waiting)).toBe(1);
        // The query was served by a server connection that PgBouncer owns.
        const servers = ["sv_active", "sv_idle", "sv_used"].map((k) => Number(pools[0]?.[k]));
        expect(servers.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
      } finally {
        await viaPooler.end();
      }
    } finally {
      await viaDirect.end();
    }
  });

  it("shows different client addresses to Postgres (informational only: they can match in CI)", async () => {
    const viaPooler = await connect(pooled);
    const viaDirect = await connect(direct);
    try {
      const a = await scalar<string | null>(viaPooler, "select inet_client_addr()::text");
      const b = await scalar<string | null>(viaDirect, "select inet_client_addr()::text");
      console.log(`client address seen by Postgres: pooled ${a}, direct ${b}`);
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
    } finally {
      await viaPooler.end();
      await viaDirect.end();
    }
  });

  async function distinctBackends(url: string): Promise<number> {
    const clients = await Promise.all(Array.from({ length: CLIENTS }, () => connect(url)));
    try {
      const pids = await Promise.all(
        clients.map(async (client) => {
          await client.query("begin");
          await client.query("select pg_sleep(0.5)");
          const pid = await scalar<number>(client, "select pg_backend_pid()");
          await client.query("commit");
          return pid;
        }),
      );
      return new Set(pids).size;
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  }

  it(`serves ${CLIENTS} concurrent clients from at most ${POOL_SIZE} backends, where a direct connection needs ${CLIENTS}`, async () => {
    expect(await distinctBackends(direct)).toBe(CLIENTS);
    const pooledBackends = await distinctBackends(pooled);
    expect(pooledBackends).toBeLessThanOrEqual(POOL_SIZE);
    expect(pooledBackends).toBeGreaterThanOrEqual(1);
  });
});

describe("our wrapper through the pooler", () => {
  it("never leaks an organization into a later transaction and reuses backends", async () => {
    const db = createDb({ connectionString: pooled, max: 3 });
    const read =
      "select NULLIF(current_setting('app.org_id', true), '')::uuid as org, pg_backend_pid() as pid";
    type Row = { org: string | null; pid: number };
    const pids: number[] = [];
    try {
      for (let i = 0; i < 40; i += 1) {
        if (i % 4 === 0 || i % 4 === 2) {
          const org = i % 4 === 0 ? ORG_A : ORG_B;
          const row = (await db.withOrg(org, (tx) => tx.query<Row>(read))).rows[0];
          expect(row?.org).toBe(org);
          pids.push(row?.pid ?? 0);
        } else {
          const row = (await db.query<Row>(read)).rows[0];
          expect(row?.org).toBeNull();
          pids.push(row?.pid ?? 0);
        }
      }
      expect(new Set(pids).size).toBeLessThan(pids.length);
      // Everything the wrapper sent was unnamed. This only looks at the backend the last query used; the real controls are
      // the wrapper's guard, the ESLint rule and the unit tests.
      const prepared = await db.query<{ n: string }>(
        "select count(*)::text as n from pg_prepared_statements",
      );
      expect(prepared.rows[0]?.n).toBe("0");
    } finally {
      await db.end();
    }
  });
});
