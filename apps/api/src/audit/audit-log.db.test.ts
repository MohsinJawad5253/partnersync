// P1-10 over real HTTP: GET /v1/audit-log with the real Better Auth, the real membership lookup and the real database
// (a throwaway migrated database), directly and through the PgBouncer twin. Also the audit helper inside a real
// transaction: it rolls back with the change, and the app role cannot rewrite the log. Run with `pnpm test:db`.
// Everything is synthetic (example.test addresses, throwaway passwords, made-up organisation names).
import { AUDIT_ACTIONS, AUDIT_LOG_MAX_LIMIT, ORGANIZATION_HEADER } from "@partnersync/contracts";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedMember, sha256 } from "../../../../packages/db/src/test-support/identity.js";
import {
  createHarness,
  signUp,
  type Harness,
  type SignedUp,
} from "../test-support/auth-harness.js";
import { encodeCursor } from "./read.js";
import { writeAudit, type AuditEvent } from "./write.js";

interface Entry {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  actorUserId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: string;
}
interface Page {
  items: Entry[];
  nextCursor: string | null;
}

const ISO_MICRO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("audit log, database %s", (_label, pooled) => {
  let h: Harness;
  let orgA = "";
  let orgB = "";
  let orgC = "";
  let admin: SignedUp;
  let pm: SignedUp;
  let finance: SignedUp;
  let viewer: SignedUp;
  let adminB: SignedUp;
  let nobody: SignedUp;
  /** The row ids the helper wrote for organisation A / B, newest last. */
  const writtenA: string[] = [];
  const writtenB: string[] = [];

  const event = (n: number, action: AuditEvent["action"] = "member.role_changed"): AuditEvent => {
    const entityId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    if (action === "invitation.created") {
      return {
        action,
        entityType: "invitation",
        entityId,
        after: { invitation_id: entityId, role: "viewer", expires_at: "2026-12-31T10:00:00.000Z" },
      };
    }
    return {
      action: "member.role_changed",
      entityType: "membership",
      entityId,
      before: { membership_id: entityId, user_id: viewer.userId, role: "viewer" },
      after: { membership_id: entityId, user_id: viewer.userId, role: "finance" },
    };
  };

  const write = (org: string, actor: SignedUp, e: AuditEvent) =>
    h.runtime.db.withOrg(org, (tx) =>
      writeAudit(tx, { actorUserId: actor.userId, organizationId: org }, e),
    );

  const get = (
    who: SignedUp | null,
    org: string | null,
    query: Record<string, string | string[]> = {},
  ) => {
    const req = request(h.app).get("/v1/audit-log").query(query);
    if (who !== null) req.set("Authorization", `Bearer ${who.bearer}`);
    if (org !== null) req.set(ORGANIZATION_HEADER, org);
    return req;
  };

  /** Everything in the table for an organisation in the order the endpoint must use. */
  const truth = async (org: string): Promise<string[]> => {
    const { rows } = await h.fx.admin<{ id: string }>(
      "select id from ps_app.audit_log where organization_id = $1 order by created_at desc, id desc",
      [org],
    );
    return rows.map((r) => r.id);
  };

  const pageThrough = async (
    who: SignedUp,
    org: string,
    query: Record<string, string>,
  ): Promise<Entry[]> => {
    const all: Entry[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const res = await get(who, org, cursor === null ? query : { ...query, cursor });
      expect(res.status).toBe(200);
      const page = res.body as Page;
      all.push(...page.items);
      cursor = page.nextCursor;
      if (cursor !== null) h.watch(cursor);
      if (cursor === null) return all;
    }
    throw new Error("pagination did not end");
  };

  beforeAll(async () => {
    h = await createHarness({ pooled });
    [admin, pm, finance, viewer, adminB, nobody] = await Promise.all([
      signUp(h, { name: "A Admin" }),
      signUp(h, { name: "A Manager" }),
      signUp(h, { name: "A Finance" }),
      signUp(h, { name: "A Viewer" }),
      signUp(h, { name: "B Admin" }),
      signUp(h, { name: "No Org" }),
    ]);
    // Organisation A is made by ps_identity.create_organization, so its first two rows are written by SQL.
    for (const [name, creator] of [
      ["Org A", admin],
      ["Org B", adminB],
      ["Org C", admin],
    ] as const) {
      const { rows } = await h.fx.admin<{ id: string }>(
        "select ps_identity.create_organization($1, $2) as id",
        [creator.userId, name],
      );
      const id = rows[0]?.id ?? "";
      if (name === "Org A") orgA = id;
      else if (name === "Org B") orgB = id;
      else orgC = id;
    }
    await seedMember(h.fx, orgA, pm.userId, "program_manager");
    await seedMember(h.fx, orgA, finance.userId, "finance");
    await seedMember(h.fx, orgA, viewer.userId, "viewer");
    // The test rows go in through the helper, as the app role, inside withOrg: one transaction each, so the rows
    // have different times.
    for (let n = 1; n <= 7; n++) writtenA.push(await write(orgA, admin, event(n)));
    writtenA.push(await write(orgA, pm, event(8, "invitation.created")));
    for (let n = 101; n <= 103; n++) writtenB.push(await write(orgB, adminB, event(n)));
    writtenB.push(await write(orgB, adminB, event(104, "invitation.created")));
    // Organisation C: 55 rows in ONE transaction, so every row has the same created_at and only the id orders them.
    await h.runtime.db.withOrg(orgC, async (tx) => {
      for (let n = 201; n <= 255; n++) {
        await writeAudit(tx, { actorUserId: admin.userId, organizationId: orgC }, event(n));
      }
    });
  });

  afterAll(async () => {
    await h?.dispose();
  });

  describe("who may read it", () => {
    it("the Admin gets 200 with the documented shape", async () => {
      const res = await get(admin, orgA);
      expect(res.status).toBe(200);
      const page = res.body as Page;
      expect(page.items.length).toBeGreaterThan(8);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual(
          [
            "action",
            "actorUserId",
            "after",
            "before",
            "createdAt",
            "entityId",
            "entityType",
            "id",
          ].sort(),
        );
        expect(item.createdAt).toMatch(ISO_MICRO);
      }
      expect(res.headers["cache-control"]).toBe("no-store");
    });

    it.each([
      ["program_manager", () => pm],
      ["finance", () => finance],
      ["viewer", () => viewer],
    ])("a %s is a member without the permission: 403 and no rows", async (_role, who) => {
      const res = await get(who(), orgA);
      expect(res.status).toBe(403);
      expect((res.body as { error: { code: string } }).error.code).toBe("forbidden");
      expect(JSON.stringify(res.body)).not.toContain(orgA);
    });

    it("a person who is not a member of the organisation gets 404, the same as for an organisation that does not exist", async () => {
      const outsider = await get(adminB, orgA); // an Admin, but of another organisation
      const none = await get(nobody, orgA); // a member of nothing
      const unknown = await get(admin, "99999999-9999-4999-8999-999999999999");
      for (const res of [outsider, none, unknown]) {
        expect(res.status).toBe(404);
        expect((res.body as { error: { code: string } }).error.code).toBe("not_found");
      }
      expect(outsider.body).toMatchObject({ error: { code: "not_found", message: "Not found" } });
    });

    it("a signed-out caller gets 401, also with a made-up bearer token", async () => {
      expect((await get(null, orgA)).status).toBe(401);
      const forged = await request(h.app)
        .get("/v1/audit-log")
        .set("Authorization", "Bearer not-a-real-token")
        .set(ORGANIZATION_HEADER, orgA);
      expect(forged.status).toBe(401);
    });

    it("a missing or malformed organisation header is 400, before any membership lookup", async () => {
      expect((await get(admin, null)).status).toBe(400);
      for (const bad of ["not-a-uuid", "1", "' or 1=1 --", `${orgA},${orgB}`]) {
        const res = await get(admin, bad);
        expect(res.status, bad).toBe(400);
        expect((res.body as { error: { code: string } }).error.code).toBe(
          "invalid_organization_header",
        );
      }
    });

    it("the organisation comes from the header only: a body or query field cannot change it", async () => {
      const res = await get(adminB, orgB, { organizationId: orgA });
      expect(res.status).toBe(400); // an unknown query field is refused, not used
      const ok = (await get(adminB, orgB, { limit: "100" })).body as Page;
      expect(ok.items.map((i) => i.id)).toEqual(await truth(orgB)); // still organisation B's rows
    });
  });

  describe("what it returns", () => {
    it("rows written by the SQL functions and by the helper are both listed, with the stored values", async () => {
      const all = await pageThrough(admin, orgA, { limit: "100" });
      const byAction = (a: string) => all.filter((e) => e.action === a);
      const created = byAction("organization.created");
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({
        entityType: "organization",
        entityId: orgA,
        actorUserId: admin.userId,
        before: null,
        after: { organization_id: orgA, created_by_user_id: admin.userId },
      });
      expect(byAction("member.added")).toHaveLength(1); // the first Admin
      const changed = byAction("member.role_changed");
      expect(changed).toHaveLength(7);
      expect(changed[0]).toMatchObject({
        entityType: "membership",
        actorUserId: admin.userId,
        before: { user_id: viewer.userId, role: "viewer" },
        after: { user_id: viewer.userId, role: "finance" },
      });
      expect(byAction("invitation.created")[0]).toMatchObject({
        actorUserId: pm.userId, // the actor is the session's user, stamped by the helper
        after: { role: "viewer" },
      });
    });

    it("lists newest first, with createdAt in UTC at the stored microsecond", async () => {
      const res = await get(admin, orgA, { limit: "100" });
      const items = (res.body as Page).items;
      expect(items.map((i) => i.id)).toEqual(await truth(orgA));
      const { rows } = await h.fx.admin<{ id: string; t: string }>(
        `select id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t
           from ps_app.audit_log where organization_id = $1`,
        [orgA],
      );
      const stored = new Map(rows.map((r) => [r.id, r.t]));
      for (const item of items) expect(item.createdAt).toBe(stored.get(item.id));
      const times = items.map((i) => i.createdAt);
      expect([...times].sort().reverse()).toEqual(times);
    });

    it("filters by action and by entity type, and by both", async () => {
      const byAction = (await get(admin, orgA, { action: "invitation.created" })).body as Page;
      expect(byAction.items).toHaveLength(1);
      const byType = (await get(admin, orgA, { entityType: "invitation" })).body as Page;
      expect(byType.items.map((i) => i.action)).toEqual(["invitation.created"]);
      const both = (
        await get(admin, orgA, { entityType: "membership", action: "member.role_changed" })
      ).body as Page;
      expect(both.items).toHaveLength(7);
      const none = (await get(admin, orgA, { entityType: "reset_link" })).body as Page;
      expect(none).toEqual({ items: [], nextCursor: null });
    });

    it("refuses a filter that is not in the catalogue, a bad limit and repeated parameters with 400", async () => {
      for (const query of [
        { action: "member.exploded" },
        { action: "member.added' or '1'='1" },
        { entityType: "audit_log" },
        { limit: "0" },
        { limit: String(AUDIT_LOG_MAX_LIMIT + 1) },
        { limit: "abc" },
        { limit: "-1" },
        { action: ["member.added", "member.removed"] },
        { unknown: "1" },
      ]) {
        const res = await get(admin, orgA, query);
        expect(res.status, JSON.stringify(query)).toBe(400);
        expect((res.body as { error: { code: string } }).error.code).toBe("validation_failed");
      }
    });

    it("every catalogue action is accepted as a filter", async () => {
      for (const action of AUDIT_ACTIONS) {
        expect((await get(admin, orgA, { action })).status, action).toBe(200);
      }
    });
  });

  describe("pagination", () => {
    it("returns every row exactly once, in order, across pages of different sizes", async () => {
      const expected = await truth(orgA);
      expect(expected.length).toBeGreaterThanOrEqual(10);
      for (const limit of ["1", "3", "4", String(expected.length), "100"]) {
        const items = await pageThrough(admin, orgA, { limit });
        expect(
          items.map((i) => i.id),
          `limit ${limit}`,
        ).toEqual(expected);
      }
    });

    it("the last page has no cursor, a page that ends exactly at the end has none either", async () => {
      const total = (await truth(orgA)).length;
      const exact = (await get(admin, orgA, { limit: String(total) })).body as Page;
      expect(exact.items).toHaveLength(total);
      expect(exact.nextCursor).toBeNull();
      const short = (await get(admin, orgA, { limit: String(total - 1) })).body as Page;
      expect(short.nextCursor).not.toBeNull();
    });

    it("defaults to 50 and caps at 100, also when many rows share one timestamp (ordered by id)", async () => {
      const expected = await truth(orgC);
      expect(expected).toHaveLength(55 + 2); // 55 helper rows and the two written by create_organization
      const first = (await get(admin, orgC)).body as Page;
      expect(first.items).toHaveLength(50);
      expect(first.nextCursor).not.toBeNull();
      const second = (await get(admin, orgC, { cursor: first.nextCursor ?? "" })).body as Page;
      expect(second.items).toHaveLength(7);
      expect(second.nextCursor).toBeNull();
      expect([...first.items, ...second.items].map((i) => i.id)).toEqual(expected);
      const big = (await get(admin, orgC, { limit: "100" })).body as Page;
      expect(big.items.map((i) => i.id)).toEqual(expected);
    });

    it("keeps a cursor valid when new rows arrive meanwhile (no row repeated, none skipped)", async () => {
      const before = await truth(orgA);
      const first = (await get(admin, orgA, { limit: "4" })).body as Page;
      const added = await write(orgA, admin, event(300));
      const rest = await pageThrough(admin, orgA, {
        limit: "4",
        cursor: first.nextCursor ?? "",
      });
      expect([...first.items, ...rest].map((i) => i.id)).toEqual(before); // the new row is newer than the cursor
      expect((await truth(orgA))[0]).toBe(added);
    });
  });

  describe("two organisations", () => {
    it("organisation B's rows never appear in A's list, and A's never in B's", async () => {
      const a = await pageThrough(admin, orgA, { limit: "100" });
      const b = await pageThrough(adminB, orgB, { limit: "100" });
      expect(a.some((e) => writtenB.includes(e.id))).toBe(false);
      expect(b.some((e) => writtenA.includes(e.id))).toBe(false);
      expect(b.map((e) => e.id)).toEqual(await truth(orgB));
      const bEntityIds = new Set(b.map((e) => e.entityId));
      expect(a.some((e) => bEntityIds.has(e.entityId) && e.entityId !== orgA)).toBe(false);
    });

    it("an action filter cannot reach another organisation's rows", async () => {
      // Both organisations have member.role_changed rows with different entity ids.
      const a = (await get(admin, orgA, { action: "member.role_changed", limit: "100" }))
        .body as Page;
      expect(a.items.length).toBeGreaterThan(0);
      expect(a.items.every((i) => !writtenB.includes(i.id))).toBe(true);
      expect(
        a.items.every((i) => !i.entityId.startsWith("00000000-0000-4000-8000-0000000001")),
      ).toBe(true);
    });

    it("a cursor taken from another organisation, or forged to point anywhere, only moves the start within the caller's own organisation", async () => {
      const b = (await get(adminB, orgB, { limit: "1" })).body as Page;
      const fromB = b.nextCursor ?? "";
      expect(fromB).not.toBe("");
      const a = (await get(admin, orgA, { cursor: fromB, limit: "100" })).body as Page;
      expect(a.items.every((i) => !writtenB.includes(i.id))).toBe(true);
      expect((await truth(orgA)).length).toBeGreaterThan(a.items.length - 1);
      // A cursor in the far future starts at the newest row: still only organisation A.
      const future = encodeCursor({
        createdAt: "9999-12-31T23:59:59.999999Z",
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      });
      const all = (await get(admin, orgA, { cursor: future, limit: "100" })).body as Page;
      expect(all.items.map((i) => i.id)).toEqual(await truth(orgA));
      // A cursor in the far past ends the list.
      const past = encodeCursor({
        createdAt: "1970-01-01T00:00:00.000001Z",
        id: "00000000-0000-4000-8000-000000000000",
      });
      expect(((await get(admin, orgA, { cursor: past })).body as Page).items).toEqual([]);
    });

    it("a tampered cursor is a 400 and the query does not run", async () => {
      const first = (await get(admin, orgA, { limit: "2" })).body as Page;
      const good = first.nextCursor ?? "";
      const text = Buffer.from(good, "base64url").toString("utf8");
      const [stamp = "", id = ""] = text.split("|");
      const forged = (s: string) => Buffer.from(s, "utf8").toString("base64url");
      for (const bad of [
        good.slice(0, -2), // cut short
        `${good}AA`, // extended
        forged(`${stamp}' or 1=1 --|${id}`),
        forged(`${stamp}|${id}' or organization_id is not null --`),
        forged(`${stamp}|${orgB}x`),
        forged(`${stamp}`),
        forged(`${stamp}|${id}|${orgB}`),
        "!!!",
        "a".repeat(201),
      ]) {
        const res = await get(admin, orgA, { cursor: bad });
        expect(res.status, bad.slice(0, 40)).toBe(400);
      }
    });
  });

  describe("the helper inside a real transaction", () => {
    const invitationInsert = `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at)
       values ($1, $2, 'viewer', $3, $4, now() + interval '7 days')`;
    const countInvitations = async (email: string): Promise<number> => {
      const { rows } = await h.fx.admin<{ n: string }>(
        "select count(*)::text as n from ps_app.invitations where invited_email = $1",
        [email],
      );
      return Number(rows[0]?.n);
    };
    const countAudit = async (): Promise<number> => (await truth(orgA)).length;

    it("saves the change and its audit row together", async () => {
      const email = "saved-together@example.test";
      const before = await countAudit();
      await h.runtime.db.withOrg(orgA, async (tx) => {
        await tx.query(invitationInsert, [orgA, email, sha256("saved-together"), admin.userId]);
        await writeAudit(
          tx,
          { actorUserId: admin.userId, organizationId: orgA },
          event(1, "invitation.created"),
        );
      });
      expect(await countInvitations(email)).toBe(1);
      expect(await countAudit()).toBe(before + 1);
    });

    it("if the audit insert fails, the change in the same transaction is rolled back", async () => {
      const email = "rolled-back@example.test";
      const before = await countAudit();
      // The context names organisation B while the transaction belongs to A: row-level security refuses the audit row.
      await expect(
        h.runtime.db.withOrg(orgA, async (tx) => {
          await tx.query(invitationInsert, [orgA, email, sha256("rolled-back"), admin.userId]);
          await writeAudit(
            tx,
            { actorUserId: admin.userId, organizationId: orgB },
            event(1, "invitation.created"),
          );
        }),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await countInvitations(email)).toBe(0);
      expect(await countAudit()).toBe(before);
      expect((await truth(orgB)).length).toBe(writtenB.length + 2);
    });

    it("if the audit event is refused by the personal-data rule, the change is rolled back too", async () => {
      const email = "refused@example.test";
      await expect(
        h.runtime.db.withOrg(orgA, async (tx) => {
          await tx.query(invitationInsert, [orgA, email, sha256("refused"), admin.userId]);
          await writeAudit(
            tx,
            { actorUserId: admin.userId, organizationId: orgA },
            {
              action: "invitation.created",
              entityType: "invitation",
              entityId: "00000000-0000-4000-8000-000000000001",
              after: { invited_email: email } as never,
            },
          );
        }),
      ).rejects.toThrow(TypeError);
      expect(await countInvitations(email)).toBe(0);
    });

    it("stamps the actor and the organisation of the context, nothing else", async () => {
      const id = await write(orgA, finance, event(1));
      const { rows } = await h.fx.admin<{ organization_id: string; actor_user_id: string }>(
        "select organization_id, actor_user_id from ps_app.audit_log where id = $1",
        [id],
      );
      expect(rows[0]).toEqual({ organization_id: orgA, actor_user_id: finance.userId });
    });
  });

  describe("append-only, as the API's own database handle", () => {
    it.each([
      ["update", "update ps_app.audit_log set action = 'x'"],
      ["delete", "delete from ps_app.audit_log"],
      ["truncate", "truncate ps_app.audit_log"],
    ])("%s is refused with SQLSTATE 42501 and the log is unchanged", async (_name, sql) => {
      const before = await truth(orgA);
      await expect(h.runtime.db.withOrg(orgA, (tx) => tx.query(sql))).rejects.toMatchObject({
        code: "42501",
      });
      expect(await truth(orgA)).toEqual(before);
    });
  });

  it("no log line holds a bearer token, a cursor or an email", () => {
    const raw = h.rawLog();
    for (const secret of h.watched) {
      if (secret !== "") expect(raw).not.toContain(secret);
    }
    expect(raw).not.toMatch(/@example\.test/);
  });
});
