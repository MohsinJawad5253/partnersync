// P1-11, pooled connections at the wrapper level: organisations A and B alternate over a REUSED connection, directly and
// through PgBouncer (transaction mode). The client pool holds ONE connection (`max: 1`), so every statement of a run goes
// over the same client and reuse is guaranteed; through the pooler the server side is shared as well.
//
// The run is model based: a fixed-seed random sequence of operations (reads under A, under B, with no organisation and
// outside any transaction; a thrown error; a SQL error; an aborted transaction; a rolled-back write; a committed write;
// a refused cross-organisation insert), and after every step the next read must equal what the model says that
// organisation owns. Hundreds of alternations, so a leaked app.org_id, a half-open transaction or a poisoned connection
// would show. Relies on wrapper.db.test.ts and pooler.db.test.ts for the single-case versions of the same facts.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, type Tx } from "./db.js";
import { createFixture, requireServices, type Fixture } from "./test-support/fixture.js";
import { seedAll, type SeedState } from "./test-support/isolation.js";
import { TABLE_CASES } from "./test-support/isolation-cases.js";

const STEPS = 600;
const SEED = 20261230;

/** mulberry32: a small deterministic generator, so a failure repeats. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const READ = `select NULLIF(current_setting('app.org_id', true), '') as setting, pg_backend_pid() as pid,
  (select coalesce(array_agg(id::text order by id), '{}'::text[]) from ps_app.organizations) as organizations,
  (select coalesce(array_agg(id::text order by id), '{}'::text[]) from ps_app.memberships) as memberships,
  (select coalesce(array_agg(id::text order by id), '{}'::text[]) from ps_app.invitations) as invitations,
  (select coalesce(array_agg(id::text order by id), '{}'::text[]) from ps_app.reset_links) as reset_links,
  (select coalesce(array_agg(id::text order by id), '{}'::text[]) from ps_app.audit_log) as audit_log`;

interface Snapshot {
  setting: string | null;
  pid: number;
  organizations: string[];
  memberships: string[];
  invitations: string[];
  reset_links: string[];
  audit_log: string[];
}

type Owned = Omit<Snapshot, "setting" | "pid">;
const TABLES = ["organizations", "memberships", "invitations", "reset_links", "audit_log"] as const;

class Boom extends Error {}

let fx: Fixture;
let state: SeedState;
const dbs: Db[] = [];

beforeAll(async () => {
  await requireServices({ pooler: true });
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  state = await seedAll(fx, TABLE_CASES);
});

afterAll(async () => {
  await Promise.all(dbs.map((db) => db.end()));
  await fx?.dispose();
});

const open = (pooled: boolean): Db => {
  const db = createDb({ connectionString: fx.urlFor(fx.roles.app, { pooled }), max: 1 });
  dbs.push(db);
  return db;
};

async function owned(org: string): Promise<Owned> {
  const out: Partial<Owned> = {};
  for (const table of TABLES) {
    const column = table === "organizations" ? "id" : "organization_id";
    const { rows } = await fx.admin<{ id: string }>(
      `select id::text from ps_app.${table} where ${column} = $1 order by id`,
      [org],
    );
    out[table] = rows.map((r) => r.id);
  }
  return out as Owned;
}

const EMPTY: Owned = {
  organizations: [],
  memberships: [],
  invitations: [],
  reset_links: [],
  audit_log: [],
};

function expectOwned(label: string, got: Snapshot, setting: string | null, expected: Owned): void {
  expect(got.setting, `${label}: app.org_id`).toBe(setting);
  for (const table of TABLES) {
    expect([...got[table]].sort(), `${label}: ${table}`).toEqual([...expected[table]].sort());
  }
}

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("organisations alternate over one reused connection, database %s", (_label, pooled) => {
  let db: Db;
  let model: Record<"A" | "B", Owned>;
  const orgOf = (which: "A" | "B") => (which === "A" ? state.orgA : state.orgB);
  const readIn = (org: string | null) =>
    org === null
      ? db.transaction(
          async (tx) =>
            (await tx.query<Record<string, unknown>>(READ)).rows[0] as unknown as Snapshot,
        )
      : db.withOrg(
          org,
          async (tx) =>
            (await tx.query<Record<string, unknown>>(READ)).rows[0] as unknown as Snapshot,
        );

  beforeAll(async () => {
    db = open(pooled);
    model = { A: await owned(state.orgA), B: await owned(state.orgB) };
  });

  it("the seeded world is not trivial: both organisations own rows in every table", () => {
    for (const which of ["A", "B"] as const) {
      for (const table of TABLES)
        expect(model[which][table].length, `${which} ${table}`).toBeGreaterThan(0);
    }
    expect(model.A.audit_log.some((id) => model.B.audit_log.includes(id))).toBe(false);
  });

  it("a fixed script: A, none, B, none, errors and rollbacks in between, every read sees only its own organisation", async () => {
    const check = async (what: "A" | "B" | "none") => {
      const snap = await readIn(what === "none" ? null : orgOf(what));
      expectOwned(
        what,
        snap,
        what === "none" ? null : orgOf(what),
        what === "none" ? EMPTY : model[what],
      );
    };
    await check("A");
    await check("none");
    await check("B");
    await check("none");
    // A thrown JavaScript error in the callback rolls back; the next transaction, for the OTHER organisation, is clean.
    await expect(
      db.withOrg(state.orgA, async (tx) => {
        await tx.query(READ);
        throw new Boom("handler failed");
      }),
    ).rejects.toBeInstanceOf(Boom);
    await check("none");
    await check("B");
    // A SQL error inside the transaction (SQLSTATE 22012) rolls back.
    await expect(db.withOrg(state.orgB, (tx) => tx.query("select 1/0"))).rejects.toMatchObject({
      code: "22012",
    });
    await check("A");
    // A refused INSERT (row security) leaves the transaction aborted; a query after it fails with 25P02, and the
    // rollback still returns the connection clean.
    await expect(
      db.withOrg(state.orgA, async (tx) => {
        await expect(
          tx.query(
            "insert into ps_app.audit_log (organization_id, action, entity_type, entity_id) values ($1, 'x.y', 'thing', gen_random_uuid())",
            [state.orgB],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await tx.query("select 1");
      }),
    ).rejects.toMatchObject({ code: "25P02" });
    await check("none");
    await check("B");
    // A write that is rolled back leaves no trace, in either organisation.
    await expect(
      db.withOrg(state.orgA, async (tx) => {
        await tx.query(
          "insert into ps_app.audit_log (organization_id, action, entity_type, entity_id) values ($1, 'x.rolled', 'thing', gen_random_uuid())",
          [state.orgA],
        );
        throw new Boom("after the write");
      }),
    ).rejects.toBeInstanceOf(Boom);
    await check("A");
    await check("B");
  });

  it("a transaction with no organisation straight after a withOrg transaction sees no tenant row and no stale setting", async () => {
    for (let i = 0; i < 40; i++) {
      const org = i % 2 === 0 ? state.orgA : state.orgB;
      const first = await readIn(org);
      expect(first.organizations).toHaveLength(1);
      const next = await readIn(null);
      expectOwned(`none after ${i % 2 === 0 ? "A" : "B"}`, next, null, EMPTY);
      const plain = (await db.query<Record<string, unknown>>(READ)).rows[0] as unknown as Snapshot;
      expectOwned(`plain query after ${i % 2 === 0 ? "A" : "B"}`, plain, null, EMPTY);
    }
  });

  it(`${STEPS} alternations in a fixed random order (seed ${SEED}), with errors, rollbacks and committed writes in the mix`, async () => {
    const next = rng(SEED);
    const pids = new Set<number>();
    const committedAudit: string[] = [];
    const counts: Record<string, number> = {};
    const note = (op: string) => void (counts[op] = (counts[op] ?? 0) + 1);

    for (let step = 0; step < STEPS; step++) {
      const which = next() < 0.5 ? "A" : "B";
      const other = which === "A" ? "B" : "A";
      const org = orgOf(which);
      const roll = next();
      const label = `step ${step}`;
      if (roll < 0.28) {
        note("read own");
        const snap = await readIn(org);
        pids.add(snap.pid);
        expectOwned(`${label} read ${which}`, snap, org, model[which]);
      } else if (roll < 0.4) {
        note("read none");
        const snap = await readIn(null);
        pids.add(snap.pid);
        expectOwned(`${label} none`, snap, null, EMPTY);
      } else if (roll < 0.46) {
        note("read outside a transaction");
        const snap = (await db.query<Record<string, unknown>>(READ)).rows[0] as unknown as Snapshot;
        expectOwned(`${label} plain`, snap, null, EMPTY);
      } else if (roll < 0.54) {
        note("thrown error");
        await expect(
          db.withOrg(org, async (tx: Tx) => {
            await tx.query(READ);
            throw new Boom(label);
          }),
        ).rejects.toBeInstanceOf(Boom);
      } else if (roll < 0.62) {
        note("sql error");
        await expect(db.withOrg(org, (tx) => tx.query("select 1/0"))).rejects.toMatchObject({
          code: "22012",
        });
      } else if (roll < 0.7) {
        note("aborted transaction");
        await expect(
          db.withOrg(org, async (tx) => {
            await tx.query("select 1/0").catch(() => undefined);
            await tx.query("select 1");
          }),
        ).rejects.toMatchObject({ code: "25P02" });
      } else if (roll < 0.78) {
        note("refused cross-organisation insert");
        await expect(
          db.withOrg(org, (tx) =>
            tx.query(
              "insert into ps_app.audit_log (organization_id, action, entity_type, entity_id) values ($1, 'x.cross', 'thing', gen_random_uuid())",
              [orgOf(other)],
            ),
          ),
        ).rejects.toMatchObject({ code: "42501" });
      } else if (roll < 0.86) {
        note("rolled-back write");
        await expect(
          db.withOrg(org, async (tx) => {
            await tx.query(
              "insert into ps_app.audit_log (organization_id, action, entity_type, entity_id) values ($1, 'x.rolled', 'thing', gen_random_uuid())",
              [org],
            );
            throw new Boom(label);
          }),
        ).rejects.toBeInstanceOf(Boom);
      } else if (roll < 0.93) {
        note("local setting in a no-organisation transaction");
        // A handler that sets app.org_id for its own transaction only (is_local = true) leaves nothing behind.
        await db.transaction(async (tx) => {
          await tx.query("select set_config('app.org_id', $1, true)", [orgOf(other)]);
        });
      } else {
        note("committed write");
        const id = randomUUID();
        await db.withOrg(org, (tx) =>
          tx.query(
            "insert into ps_app.audit_log (id, organization_id, action, entity_type, entity_id) values ($1, $2, 'x.committed', 'thing', gen_random_uuid())",
            [id, org],
          ),
        );
        model[which].audit_log.push(id);
        committedAudit.push(id);
      }
    }
    // Every committed write is in the database, in its own organisation only.
    const finalA = await owned(state.orgA);
    const finalB = await owned(state.orgB);
    expect([...finalA.audit_log].sort()).toEqual([...model.A.audit_log].sort());
    expect([...finalB.audit_log].sort()).toEqual([...model.B.audit_log].sort());
    expect(finalA.audit_log.filter((id) => finalB.audit_log.includes(id))).toEqual([]);
    // Not vacuous: every kind of step ran, and the connection really was reused.
    expect(Object.keys(counts)).toHaveLength(10);
    expect(committedAudit.length).toBeGreaterThan(0);
    if (!pooled) expect(pids.size, "one client over a direct connection is one backend").toBe(1);
    else expect(pids.size).toBeLessThanOrEqual(5);
    const rolled = await fx.admin<{ n: string }>(
      "select count(*)::text as n from ps_app.audit_log where action in ('x.rolled', 'x.cross')",
    );
    expect(rolled.rows[0]?.n).toBe("0");
    const prepared = await db.query<{ n: string }>(
      "select count(*)::text as n from pg_prepared_statements",
    );
    expect(prepared.rows[0]?.n).toBe("0");
  });

  it("200 requests queued at once on the one connection each get their own organisation's rows", async () => {
    const next = rng(SEED + 1);
    const jobs = Array.from({ length: 200 }, (_, i) => {
      const which: "A" | "B" = next() < 0.5 ? "A" : "B";
      const roll = next();
      return { i, which, roll };
    });
    const results = await Promise.all(
      jobs.map(async ({ i, which, roll }) => {
        const org = orgOf(which);
        if (roll < 0.5) {
          expectOwned(`queued ${i} ${which}`, await readIn(org), org, model[which]);
        } else if (roll < 0.7) {
          expectOwned(`queued ${i} none`, await readIn(null), null, EMPTY);
        } else if (roll < 0.85) {
          await expect(
            db.withOrg(org, async (tx) => {
              await tx.query(READ);
              throw new Boom(`queued ${i}`);
            }),
          ).rejects.toBeInstanceOf(Boom);
        } else {
          await expect(db.withOrg(org, (tx) => tx.query("select 1/0"))).rejects.toMatchObject({
            code: "22012",
          });
        }
        return i;
      }),
    );
    expect(results).toHaveLength(200);
    expectOwned("after the burst", await readIn(null), null, EMPTY);
  });

  it("two clients, one always in A and one always in B, interleaved on the shared server connections, never see each other", async () => {
    const dbA = open(pooled);
    const dbB = open(pooled);
    const loop = async (client: Db, which: "A" | "B", seed: number) => {
      const next = rng(seed);
      for (let i = 0; i < 150; i++) {
        const org = orgOf(which);
        const r = next();
        if (r < 0.6) {
          const snap = await client.withOrg(
            org,
            async (tx) =>
              (await tx.query<Record<string, unknown>>(READ)).rows[0] as unknown as Snapshot,
          );
          expectOwned(`${which} client ${i}`, snap, org, model[which]);
        } else if (r < 0.8) {
          const snap = await client.transaction(
            async (tx) =>
              (await tx.query<Record<string, unknown>>(READ)).rows[0] as unknown as Snapshot,
          );
          expectOwned(`${which} client ${i} none`, snap, null, EMPTY);
        } else {
          await expect(
            client.withOrg(org, async () => {
              throw new Boom("x");
            }),
          ).rejects.toBeInstanceOf(Boom);
        }
      }
    };
    await Promise.all([loop(dbA, "A", SEED + 2), loop(dbB, "B", SEED + 3)]);
  });
});
