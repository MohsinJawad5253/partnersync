// P1-11, pooled connections through the HTTP API: requests for organisation A and organisation B alternate from a person
// who belongs to both, and the app and auth database pools hold ONE connection each (`appPoolSize: 1`, `authPoolSize: 1`),
// so every request reuses the same connection, directly and through PgBouncer (transaction mode). A fixed-seed random
// sequence of hundreds of requests mixes reads, writes, refusals (404, 403) and errors inside a transaction (a 409 that
// rolls back, a 500 from a failing audit insert), and after EVERY response the ids must be exactly what the database says
// that organisation owns: the response for A never holds B's data, and the other way round.
// Relies on the db-level version (packages/db/src/pool-reuse.db.test.ts) for the wrapper and on membership.db.test.ts for
// the resolver; this file adds the whole HTTP path on a reused connection.
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ADMIN_URL,
  POOLER_PORT,
  oneShot,
  urlFor,
} from "../../../../packages/db/src/test-support/fixture.js";
import { createHarness, type Harness, type SignedUp } from "../test-support/auth-harness.js";
import {
  buildWorld,
  signUpCallers,
  SHARED_EMAIL,
  type Callers,
  type World,
} from "../test-support/isolation/world.js";

const STEPS = 300;
const SEED = 20261230;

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

type Which = "A" | "B";
const other = (which: Which): Which => (which === "A" ? "B" : "A");

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("HTTP requests alternate over one reused connection, database %s", (_label, pooled) => {
  let h: Harness;
  let c: Callers;
  let w: World;

  const call = (
    who: SignedUp,
    method: "get" | "post" | "patch",
    path: string,
    org: string | null,
    body?: object,
  ) => {
    const r = request(h.app)[method](path).set("Authorization", `Bearer ${who.bearer}`);
    if (org !== null) r.set(ORGANIZATION_HEADER, org);
    return body === undefined ? r : r.send(body);
  };

  /** What the database says organisation `org` owns, read as the superuser. */
  const truth = async (
    table: "memberships" | "invitations" | "audit_log",
    org: string,
    column: string = "id",
  ) => {
    const { rows } = await h.fx.admin<{ v: string }>(
      `select ${column} as v from ps_app.${table} where organization_id = $1 order by 1`,
      [org],
    );
    return rows.map((r) => r.v);
  };
  const sorted = (ids: string[]) => [...ids].sort();

  beforeAll(async () => {
    h = await createHarness({ pooled, appPoolSize: 1, authPoolSize: 1 });
    c = await signUpCallers(h);
    w = await buildWorld(h, c);
  });
  afterAll(async () => {
    await h?.dispose();
  });

  /** The response for organisation `which` is exactly its own, and holds nothing exclusive to the other one. */
  function expectOwn(label: string, which: Which, res: { status: number; body: unknown }): void {
    expect(res.status, label).toBe(200);
    const text = JSON.stringify(res.body);
    for (const secret of w.exclusive(other(which)))
      expect(text, `${label}: ${secret}`).not.toContain(secret);
  }

  async function readOp(op: number, which: Which): Promise<void> {
    const org = w.org(which).id;
    const label = `${which} op ${op}`;
    if (op === 0) {
      const res = await call(c.both, "get", "/v1/organization", org);
      expectOwn(label, which, res);
      expect((res.body as { organization: { id: string } }).organization.id).toBe(org);
    } else if (op === 1) {
      const res = await call(c.both, "get", "/v1/members", org);
      expectOwn(label, which, res);
      const ids = (res.body as { members: { userId: string }[] }).members.map((m) => m.userId);
      expect(sorted(ids), label).toEqual(sorted(await truth("memberships", org, "user_id")));
    } else if (op === 2) {
      const res = await call(c.both, "get", "/v1/invitations?limit=100", org);
      expectOwn(label, which, res);
      const ids = (res.body as { invitations: { id: string }[] }).invitations.map((i) => i.id);
      expect(sorted(ids), label).toEqual(sorted(await truth("invitations", org)));
    } else {
      const res = await call(c.both, "get", "/v1/audit-log?limit=100", org);
      expectOwn(label, which, res);
      const ids = (res.body as { items: { id: string }[] }).items.map((i) => i.id);
      expect(sorted(ids), label).toEqual(sorted(await truth("audit_log", org)));
    }
  }

  it("the world is the overlapping one: the same organisation name, one Admin in both", () => {
    expect(w.A.name).toBe(w.B.name);
    expect(w.A.userIds.filter((id) => w.B.userIds.includes(id))).toContain(c.both.userId);
  });

  it(`${STEPS} alternating requests in a fixed random order (seed ${SEED}), reads, writes, refusals and rolled-back errors`, async () => {
    const next = rng(SEED);
    const counts: Record<string, number> = {};
    const note = (op: string) => void (counts[op] = (counts[op] ?? 0) + 1);
    for (let step = 0; step < STEPS; step++) {
      const which: Which = next() < 0.5 ? "A" : "B";
      const org = w.org(which).id;
      const roll = next();
      if (roll < 0.4) {
        note("read");
        await readOp(Math.floor(next() * 4), which);
      } else if (roll < 0.5) {
        note("organizations list (no header, outside any transaction)");
        const res = await call(c.both, "get", "/v1/organizations", null);
        const ids = (res.body as { organizations: { id: string }[] }).organizations.map(
          (o) => o.id,
        );
        expect(res.status).toBe(200);
        expect(ids).toEqual(expect.arrayContaining([w.A.id, w.B.id]));
      } else if (roll < 0.62) {
        note("create an invitation");
        const before = await truth("invitations", org);
        const otherBefore = await truth("invitations", w.org(other(which)).id);
        const res = await call(c.both, "post", "/v1/invitations", org, {
          email: SHARED_EMAIL,
          role: "viewer",
        });
        expect(res.status, `step ${step}`).toBe(201);
        const id = (res.body as { id: string }).id;
        expect(sorted(await truth("invitations", org))).toEqual(sorted([...before, id]));
        expect(sorted(await truth("invitations", w.org(other(which)).id))).toEqual(
          sorted(otherBefore),
        );
      } else if (roll < 0.72) {
        note("409 inside the transaction (revoke twice)");
        const created = await call(c.both, "post", "/v1/invitations", org, {
          email: SHARED_EMAIL,
          role: "viewer",
        });
        const id = (created.body as { id: string }).id;
        expect((await call(c.both, "post", `/v1/invitations/${id}/revoke`, org)).status).toBe(200);
        const audit = (await truth("audit_log", org)).length;
        const again = await call(c.both, "post", `/v1/invitations/${id}/revoke`, org);
        expect(again.status).toBe(409);
        expect(
          (await truth("audit_log", org)).length,
          "the refused revoke wrote no audit row",
        ).toBe(audit);
        // The other organisation cannot revoke it either: 404 (the id is not theirs), with nothing written there.
        const otherAudit = (await truth("audit_log", w.org(other(which)).id)).length;
        const foreign = await call(
          c.both,
          "post",
          `/v1/invitations/${id}/revoke`,
          w.org(other(which)).id,
        );
        expect(foreign.status).toBe(404);
        expect((await truth("audit_log", w.org(other(which)).id)).length).toBe(otherAudit);
      } else if (roll < 0.8) {
        note("404 for an unknown member inside the transaction");
        const res = await call(c.both, "patch", "/v1/members/no-such-user", org, {
          role: "viewer",
        });
        expect(res.status).toBe(404);
      } else if (roll < 0.88) {
        note("404 for a person who is not a member");
        const res = await call(c.outsider, "get", "/v1/members", org);
        expect(res.status).toBe(404);
      } else if (roll < 0.94) {
        note("403 for a Viewer");
        // The Viewer of A asks about A (403); about B she is not a member (404).
        expect((await call(c.viewerA, "get", "/v1/members", w.A.id)).status).toBe(403);
        expect((await call(c.viewerA, "get", "/v1/members", w.B.id)).status).toBe(404);
      } else {
        note("two organisations back to back");
        await readOp(1, "A");
        await readOp(1, "B");
        await readOp(1, "A");
      }
    }
    expect(Object.keys(counts)).toHaveLength(8);
  });

  it("a 500 inside the transaction (the audit insert fails) rolls back and the next request for the other organisation is clean", async () => {
    const name = "test_block_invitation_created";
    await h.fx.admin(
      `alter table ps_app.audit_log add constraint ${name} check (action <> 'invitation.created') not valid`,
    );
    try {
      for (let i = 0; i < 20; i++) {
        const which: Which = i % 2 === 0 ? "A" : "B";
        const before = await truth("invitations", w.org(which).id);
        const failed = await call(c.both, "post", "/v1/invitations", w.org(which).id, {
          email: SHARED_EMAIL,
          role: "viewer",
        });
        expect(failed.status, `request ${i}`).toBe(500);
        expect(await truth("invitations", w.org(which).id), "rolled back").toEqual(before);
        // Immediately the OTHER organisation, on the same connection.
        await readOp(2, other(which));
        await readOp(3, which);
      }
    } finally {
      await h.fx.admin(`alter table ps_app.audit_log drop constraint ${name}`);
    }
  });

  it("150 requests sent at once for A and B on the one connection each get their own organisation's data", async () => {
    const next = rng(SEED + 1);
    const jobs = Array.from({ length: 150 }, (_v, i) => ({
      i,
      which: (next() < 0.5 ? "A" : "B") as Which,
      op: Math.floor(next() * 4),
    }));
    await Promise.all(jobs.map(({ which, op }) => readOp(op, which)));
    // The viewer and the outsider are refused in the same burst, whatever else is queued.
    const refusals = await Promise.all([
      call(c.viewerA, "get", "/v1/members", w.A.id),
      call(c.outsider, "get", "/v1/members", w.B.id),
      call(c.viewerA, "get", "/v1/members", w.B.id),
    ]);
    expect(refusals.map((r) => r.status)).toEqual([403, 404, 404]);
  });

  it("the connection really was reused: one client of each pool, and in the pooler one client of the app role", async () => {
    if (!pooled) {
      const { rows } = await oneShot<{ role: string; n: string }>(
        h.fx.adminDbUrl,
        `select usename as role, count(*)::text as n from pg_stat_activity
          where datname = current_database() and usename in ($1, $2) group by usename`,
        [h.fx.roles.app, h.fx.roles.auth],
      );
      for (const r of rows) expect(Number(r.n), `connections of ${r.role}`).toBeLessThanOrEqual(1);
      expect(rows.length).toBeGreaterThan(0);
    } else {
      const admin = urlFor(
        ADMIN_URL,
        new URL(ADMIN_URL).username,
        decodeURIComponent(new URL(ADMIN_URL).password),
        "pgbouncer",
        POOLER_PORT,
      );
      const { rows } = await oneShot<{ user: string; database: string; type: string }>(
        admin,
        "SHOW CLIENTS",
      );
      const mine = rows.filter(
        (r) => r.database === h.fx.dbName && [h.fx.roles.app, h.fx.roles.auth].includes(r.user),
      );
      const perRole = new Map<string, number>();
      for (const r of mine) perRole.set(r.user, (perRole.get(r.user) ?? 0) + 1);
      for (const [role, n] of perRole)
        expect(n, `pooler clients of ${role}`).toBeLessThanOrEqual(1);
      expect(perRole.size).toBeGreaterThan(0);
    }
  });
});
