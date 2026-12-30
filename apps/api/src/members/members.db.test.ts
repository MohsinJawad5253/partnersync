// P1-07 over real HTTP: me, organisations and members, with the real Better Auth, the real membership lookup and a
// throwaway migrated database (migration 0006 included), directly and through the PgBouncer twin. Run with
// `pnpm test:db`; it fails (never skips) when Postgres or the pooler is down.
// Everything is synthetic: example.test addresses, throwaway passwords, made-up organisation names.
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  newToken,
  seedMember,
  seedResetLink,
  sha256,
} from "../../../../packages/db/src/test-support/identity.js";
import {
  createHarness,
  trustedOrigin,
  type Harness,
  signUp,
  type SignedUp,
} from "../test-support/auth-harness.js";

type Role = "admin" | "program_manager" | "finance" | "viewer";
type Method = "get" | "patch" | "delete";

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}
interface AuditRow {
  action: string;
  entity_type: string;
  entity_id: string;
  actor_user_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("organizations and members, database %s", (_label, pooled) => {
  let h: Harness;
  /** One person per role slot, plus extras. Every test builds its own organisation from them. */
  let a1: SignedUp;
  let a2: SignedUp;
  let a3: SignedUp;
  let pm: SignedUp;
  let fin: SignedUp;
  let vw: SignedUp;
  let outsider: SignedUp;
  let nobody: SignedUp;
  let everyone: SignedUp[] = [];
  let orgCounter = 0;

  const call = (
    method: Method,
    path: string,
    who: SignedUp | null,
    org: string | null,
    body?: Record<string, unknown>,
  ) => {
    const req = request(h.app)[method](path);
    if (who !== null) req.set("Authorization", `Bearer ${who.bearer}`);
    if (org !== null) req.set(ORGANIZATION_HEADER, org);
    return body === undefined ? req : req.send(body);
  };
  const errorOf = (res: { body: unknown }) => (res.body as ErrorBody).error;

  /** A new organisation. The first person is the creator and the Admin; the others are added with the given role. */
  const newOrg = async (members: [SignedUp, Role][]): Promise<string> => {
    const [first, ...rest] = members;
    if (first === undefined || first[1] !== "admin")
      throw new Error("the first member is the Admin");
    const { rows } = await h.fx.admin<{ id: string }>(
      "select ps_identity.create_organization($1, $2) as id",
      [first[0].userId, `Org ${++orgCounter}`],
    );
    const id = rows[0]?.id ?? "";
    for (const [who, role] of rest) await seedMember(h.fx, id, who.userId, role);
    return id;
  };

  const roleOf = async (org: string, who: SignedUp): Promise<string | null> => {
    const { rows } = await h.fx.admin<{ role: string }>(
      "select role from ps_app.memberships where organization_id = $1 and user_id = $2",
      [org, who.userId],
    );
    return rows[0]?.role ?? null;
  };
  const membershipId = async (org: string, who: SignedUp): Promise<string> => {
    const { rows } = await h.fx.admin<{ id: string }>(
      "select id from ps_app.memberships where organization_id = $1 and user_id = $2",
      [org, who.userId],
    );
    return rows[0]?.id ?? "";
  };
  const adminCount = async (org: string): Promise<number> => {
    const { rows } = await h.fx.admin<{ n: number }>(
      "select count(*)::int as n from ps_app.memberships where organization_id = $1 and role = 'admin'",
      [org],
    );
    return rows[0]?.n ?? 0;
  };
  const auditRows = async (org: string, action?: string): Promise<AuditRow[]> => {
    const { rows } = await h.fx.admin<AuditRow>(
      `select action, entity_type, entity_id, actor_user_id, before, after from ps_app.audit_log
       where organization_id = $1 and ($2::text is null or action = $2) order by created_at, id`,
      [org, action ?? null],
    );
    return rows;
  };
  /** Rows the API wrote: everything except the three actions the SQL functions write. */
  const apiAudit = async (org: string): Promise<AuditRow[]> =>
    (await auditRows(org)).filter(
      (r) => !["organization.created", "member.added", "invitation.accepted"].includes(r.action),
    );

  /** An invitation made as the app role under withOrg (P1-08 builds the route later), with a SHA-256 token hash. */
  const addInvitation = async (
    org: string,
    creator: SignedUp,
    options: { role?: Role; revoked?: boolean } = {},
  ): Promise<{ id: string; hash: Buffer }> => {
    const hash = sha256(newToken());
    const { rows } = await h.runtime.db.withOrg(org, (tx) =>
      tx.query<{ id: string }>(
        `insert into ps_app.invitations
           (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at, revoked_at)
         values ($1, $2, $3, $4, $5, now() + interval '7 days', $6) returning id`,
        [
          org,
          `invitee-${orgCounter}-${newToken().slice(0, 6).toLowerCase()}@example.test`,
          options.role ?? "viewer",
          hash,
          creator.userId,
          options.revoked === true ? new Date().toISOString() : null,
        ],
      ),
    );
    return { id: rows[0]?.id ?? "", hash };
  };
  const previewRows = async (hash: Buffer): Promise<number> =>
    (await h.runtime.db.query("select * from ps_identity.preview_invitation($1)", [hash])).rows
      .length;

  const lockAdmins = (org: string, hold: Promise<void>, locked: () => void) =>
    h.runtime.db.withOrg(org, async (tx) => {
      await tx.query(
        "select id from ps_app.memberships where role = 'admin' order by id for update",
      );
      locked();
      await hold;
    });
  const waitForLockWaiters = async (count: number): Promise<void> => {
    for (let i = 0; i < 400; i++) {
      const { rows } = await h.fx.admin<{ n: number }>(
        "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
      );
      if ((rows[0]?.n ?? 0) >= count) return;
      await sleep(25);
    }
    throw new Error("the requests never started waiting for the Admin lock");
  };

  beforeAll(async () => {
    h = await createHarness({ pooled });
    const people = await Promise.all(
      ["One", "Two", "Three", "Pat", "Fin", "View", "Out", "None"].map((name) =>
        signUp(h, { name: `Person ${name}` }),
      ),
    );
    [a1, a2, a3, pm, fin, vw, outsider, nobody] = people as [
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
    ];
    everyone = people;
  });

  afterAll(async () => {
    await h?.dispose();
  });

  const standardOrg = () =>
    newOrg([
      [a1, "admin"],
      [a2, "admin"],
      [pm, "program_manager"],
      [fin, "finance"],
      [vw, "viewer"],
    ]);

  describe("every route against four roles, a non-member and a signed-out caller", () => {
    const callers: [Role, () => SignedUp][] = [
      ["admin", () => a1],
      ["program_manager", () => pm],
      ["finance", () => fin],
      ["viewer", () => vw],
    ];

    it.each(callers)(
      "GET /v1/me as %s: the caller's own id, name and email, and nothing else",
      async (_role, who) => {
        const org = await standardOrg();
        const person = who();
        const res = await call("get", "/v1/me", person, org);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          id: person.userId,
          name: expect.stringContaining("Person"),
          email: person.email,
        });
        expect(Object.keys(res.body as object).sort()).toEqual(["email", "id", "name"]);
      },
    );

    it("GET /v1/me needs a session but no organisation: a member of nothing gets 200, a signed-out caller 401", async () => {
      const res = await call("get", "/v1/me", nobody, null);
      expect(res.status).toBe(200);
      expect((res.body as { id: string }).id).toBe(nobody.userId);
      expect((await call("get", "/v1/me", null, null)).status).toBe(401);
      expect(errorOf(await call("get", "/v1/me", null, null)).code).toBe("unauthenticated");
    });

    it.each(callers)(
      "GET /v1/organizations as %s: the caller's organisations and role, no header needed",
      async (role, who) => {
        const org = await standardOrg();
        const res = await call("get", "/v1/organizations", who(), null);
        expect(res.status).toBe(200);
        const list = (res.body as { organizations: { id: string; name: string; role: string }[] })
          .organizations;
        expect(list.find((o) => o.id === org)).toMatchObject({ role });
      },
    );

    it("GET /v1/organizations: a member of nothing gets an empty list, a signed-out caller 401", async () => {
      const res = await call("get", "/v1/organizations", nobody, null);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ organizations: [] });
      expect((await call("get", "/v1/organizations", null, null)).status).toBe(401);
    });

    it.each(callers)(
      "GET /v1/organization as %s: 200 with the organisation and the caller's role",
      async (role, who) => {
        const org = await standardOrg();
        const res = await call("get", "/v1/organization", who(), org);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          organization: { id: org, name: expect.stringMatching(/^Org \d+$/) },
          role,
        });
      },
    );

    it.each(callers)("GET /v1/members as %s", async (role, who) => {
      const org = await standardOrg();
      const res = await call("get", "/v1/members", who(), org);
      if (role === "admin") {
        expect(res.status).toBe(200);
        const members = (res.body as { members: Record<string, string>[] }).members;
        expect(members.map((m) => `${m["userId"]}:${m["role"]}`).sort()).toEqual(
          [
            `${a1.userId}:admin`,
            `${a2.userId}:admin`,
            `${pm.userId}:program_manager`,
            `${fin.userId}:finance`,
            `${vw.userId}:viewer`,
          ].sort(),
        );
        for (const m of members) {
          expect(Object.keys(m).sort()).toEqual(["email", "joinedAt", "name", "role", "userId"]);
          expect(m["joinedAt"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        }
      } else {
        // A member without the permission: 403, and the body carries no member data.
        expect(res.status).toBe(403);
        expect(errorOf(res).code).toBe("forbidden");
        expect(JSON.stringify(res.body)).not.toContain("@");
      }
    });

    it.each(callers)("PATCH and DELETE /v1/members/:userId as %s", async (role, who) => {
      const org = await standardOrg();
      const patch = await call("patch", `/v1/members/${vw.userId}`, who(), org, {
        role: "finance",
      });
      const del = await call("delete", `/v1/members/${vw.userId}`, who(), org);
      if (role === "admin") {
        expect(patch.status).toBe(200);
        expect(patch.body).toEqual({ userId: vw.userId, role: "finance", changed: true });
        expect(del.status).toBe(204);
        expect(await roleOf(org, vw)).toBeNull();
      } else {
        expect(patch.status).toBe(403);
        expect(del.status).toBe(403);
        expect(await roleOf(org, vw)).toBe("viewer");
        expect(await apiAudit(org)).toEqual([]);
      }
    });

    it("a person who is not a member of the organisation gets 404 on every organisation route, 401 when signed out", async () => {
      const org = await standardOrg();
      const routes: [Method, string, Record<string, unknown>?][] = [
        ["get", "/v1/organization"],
        ["get", "/v1/members"],
        ["patch", `/v1/members/${vw.userId}`, { role: "admin" }],
        ["delete", `/v1/members/${vw.userId}`],
      ];
      for (const [method, path, body] of routes) {
        for (const who of [outsider, nobody]) {
          const res = await call(method, path, who, org, body);
          expect(res.status, `${method} ${path}`).toBe(404);
          expect(errorOf(res).code).toBe("not_found");
        }
        expect((await call(method, path, null, org, body)).status, `${method} ${path}`).toBe(401);
      }
      // The answer for an organisation that does not exist is the same.
      const none = await call("get", "/v1/members", a1, "99999999-9999-4999-8999-999999999999");
      const out = await call("get", "/v1/members", outsider, org);
      expect({ ...errorOf(none), requestId: "x" }).toEqual({ ...errorOf(out), requestId: "x" });
      expect(await roleOf(org, vw)).toBe("viewer");
    });

    it("a missing or malformed organisation header is 400 on every organisation route", async () => {
      const routes: [Method, string][] = [
        ["get", "/v1/organization"],
        ["get", "/v1/members"],
        ["patch", `/v1/members/${vw.userId}`],
        ["delete", `/v1/members/${vw.userId}`],
      ];
      for (const [method, path] of routes) {
        for (const header of [null, "", "not-a-uuid", "1' or '1'='1"]) {
          const res = await call(method, path, a1, header);
          expect(res.status, `${method} ${path} ${String(header)}`).toBe(400);
          expect(errorOf(res).code).toBe("invalid_organization_header");
        }
      }
    });
  });

  describe("targets and input", () => {
    it("another organisation's user, an unknown user and a user who is not a member are all the same 404, and change nothing", async () => {
      const orgA = await standardOrg();
      const orgB = await newOrg([
        [outsider, "admin"],
        [nobody, "viewer"],
      ]);
      const bodies: ErrorBody[] = [];
      for (const target of [outsider, nobody]) {
        const patch = await call("patch", `/v1/members/${target.userId}`, a1, orgA, {
          role: "admin",
        });
        const del = await call("delete", `/v1/members/${target.userId}`, a1, orgA);
        expect([patch.status, del.status]).toEqual([404, 404]);
        bodies.push(patch.body as ErrorBody, del.body as ErrorBody);
      }
      const unknown = await call("delete", "/v1/members/no-such-user", a1, orgA);
      expect(unknown.status).toBe(404);
      bodies.push(unknown.body as ErrorBody);
      const normal = bodies.map((b) => ({ code: b.error.code, message: b.error.message }));
      expect(new Set(normal.map((n) => JSON.stringify(n))).size).toBe(1);
      expect(await roleOf(orgB, outsider)).toBe("admin");
      expect(await roleOf(orgB, nobody)).toBe("viewer");
      expect(await apiAudit(orgA)).toEqual([]);
      expect(await apiAudit(orgB)).toEqual([]);
    });

    it("a person in two organisations is changed in the organisation of the header only", async () => {
      const orgA = await standardOrg();
      const orgB = await newOrg([
        [outsider, "admin"],
        [pm, "finance"],
      ]);
      const res = await call("patch", `/v1/members/${pm.userId}`, a1, orgA, { role: "viewer" });
      expect(res.status).toBe(200);
      expect(await roleOf(orgA, pm)).toBe("viewer");
      expect(await roleOf(orgB, pm)).toBe("finance");
      // The Admin of A cannot touch B by naming it anywhere but the header: the header says A.
      expect((await call("delete", `/v1/members/${outsider.userId}`, a1, orgA)).status).toBe(404);
      expect(await roleOf(orgB, outsider)).toBe("admin");
    });

    it("refuses an unknown role, a missing role, extra fields and a body that names an organisation or an actor (400)", async () => {
      const org = await standardOrg();
      const attempts: Record<string, unknown>[] = [
        { role: "owner" },
        { role: "ADMIN" },
        { role: "" },
        { role: 1 },
        {},
        { role: "viewer", organizationId: "99999999-9999-4999-8999-999999999999" },
        { role: "viewer", actorUserId: a2.userId },
        { role: "viewer", userId: a2.userId },
      ];
      for (const body of attempts) {
        const res = await call("patch", `/v1/members/${pm.userId}`, a1, org, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(errorOf(res).code).toBe("validation_failed");
      }
      expect(await roleOf(org, pm)).toBe("program_manager");
      expect(await apiAudit(org)).toEqual([]);
    });

    it("refuses a malformed user id in the path (400) before any lookup", async () => {
      const org = await standardOrg();
      for (const id of ["a.b", "a%20b", "a%2Fb", "x".repeat(201), "a'b", "..%2F..", "%00"]) {
        const patch = await call("patch", `/v1/members/${id}`, a1, org, { role: "viewer" });
        const del = await call("delete", `/v1/members/${id}`, a1, org);
        expect([patch.status, del.status], id).toEqual([400, 400]);
      }
    });

    it("the same role again: 200, changed false, nothing written and no audit row", async () => {
      const org = await standardOrg();
      const res = await call("patch", `/v1/members/${pm.userId}`, a1, org, {
        role: "program_manager",
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ userId: pm.userId, role: "program_manager", changed: false });
      expect(await apiAudit(org)).toEqual([]);
      // Even the Admin to Admin case, which would otherwise take part in the last-Admin check.
      const same = await call("patch", `/v1/members/${a1.userId}`, a1, org, { role: "admin" });
      expect(same.body).toEqual({ userId: a1.userId, role: "admin", changed: false });
      expect(await apiAudit(org)).toEqual([]);
    });
  });

  describe("access ends on the very next request", () => {
    it("a removed member gets 404 on organisation routes at once, and the organisation leaves their list", async () => {
      const org = await standardOrg();
      expect((await call("get", "/v1/organization", pm, org)).status).toBe(200);
      expect((await call("delete", `/v1/members/${pm.userId}`, a1, org)).status).toBe(204);
      for (const path of ["/v1/organization", "/v1/members", "/v1/audit-log"]) {
        const res = await call("get", path, pm, org);
        expect(res.status, path).toBe(404);
      }
      const mine = await call("get", "/v1/organizations", pm, null);
      expect(
        (mine.body as { organizations: { id: string }[] }).organizations.map((o) => o.id),
      ).not.toContain(org);
    });

    it("a demoted Admin gets 403 on an admin-only route that answered 200 before", async () => {
      const org = await standardOrg();
      expect((await call("get", "/v1/members", a2, org)).status).toBe(200);
      expect(
        (await call("patch", `/v1/members/${a2.userId}`, a1, org, { role: "viewer" })).status,
      ).toBe(200);
      expect((await call("get", "/v1/members", a2, org)).status).toBe(403);
      expect((await call("get", "/v1/organization", a2, org)).status).toBe(200); // still a member, now a Viewer
    });

    it("a promoted member can use the admin route on the next request", async () => {
      const org = await standardOrg();
      expect((await call("get", "/v1/members", vw, org)).status).toBe(403);
      await call("patch", `/v1/members/${vw.userId}`, a1, org, { role: "admin" });
      expect((await call("get", "/v1/members", vw, org)).status).toBe(200);
    });
  });

  describe("two organisations", () => {
    it("lists, members and the organisation route show one organisation at a time, chosen by the header", async () => {
      const orgA = await newOrg([
        [a1, "admin"],
        [pm, "viewer"],
      ]);
      const orgB = await newOrg([
        [outsider, "admin"],
        [a1, "viewer"],
        [fin, "finance"],
      ]);
      const mine = await call("get", "/v1/organizations", a1, null);
      const roles = Object.fromEntries(
        (mine.body as { organizations: { id: string; role: string }[] }).organizations.map((o) => [
          o.id,
          o.role,
        ]),
      );
      expect(roles[orgA]).toBe("admin");
      expect(roles[orgB]).toBe("viewer");

      const inA = await call("get", "/v1/members", a1, orgA);
      expect(
        (inA.body as { members: { userId: string }[] }).members.map((m) => m.userId).sort(),
      ).toEqual([a1.userId, pm.userId].sort());
      // In B the same person is a Viewer: 403, and no member of B is shown.
      const inB = await call("get", "/v1/members", a1, orgB);
      expect(inB.status).toBe(403);
      expect(JSON.stringify(inB.body)).not.toContain(fin.userId);
      expect((await call("get", "/v1/organization", a1, orgB)).body).toMatchObject({
        organization: { id: orgB },
        role: "viewer",
      });
      // The Admin of B cannot see or change A.
      expect((await call("get", "/v1/members", outsider, orgA)).status).toBe(404);
      expect((await call("delete", `/v1/members/${pm.userId}`, outsider, orgB)).status).toBe(404);
      expect(await roleOf(orgA, pm)).toBe("viewer");
    });
  });

  describe("the audit rows of a change", () => {
    it("PATCH writes one member.role_changed row with before, after and the actor from the session", async () => {
      const org = await standardOrg();
      const id = await membershipId(org, fin);
      expect(
        (await call("patch", `/v1/members/${fin.userId}`, a1, org, { role: "program_manager" }))
          .status,
      ).toBe(200);
      const rows = await apiAudit(org);
      expect(rows).toEqual([
        {
          action: "member.role_changed",
          entity_type: "membership",
          entity_id: id,
          actor_user_id: a1.userId,
          before: { membership_id: id, user_id: fin.userId, role: "finance" },
          after: { membership_id: id, user_id: fin.userId, role: "program_manager" },
        },
      ]);
    });

    it("DELETE writes one member.removed row with the counts, and the actor is the caller (a body cannot change it)", async () => {
      const org = await standardOrg();
      const id = await membershipId(org, vw);
      expect((await call("delete", `/v1/members/${vw.userId}`, a2, org)).status).toBe(204);
      expect(await apiAudit(org)).toEqual([
        {
          action: "member.removed",
          entity_type: "membership",
          entity_id: id,
          actor_user_id: a2.userId,
          before: { membership_id: id, user_id: vw.userId, role: "viewer" },
          after: { invitations_revoked: 0, reset_links_cancelled: 0 },
        },
      ]);
    });

    it("no audit row of any kind holds an email address or a name", async () => {
      const org = await standardOrg();
      await call("patch", `/v1/members/${pm.userId}`, a1, org, { role: "finance" });
      await call("patch", `/v1/members/${a2.userId}`, a1, org, { role: "viewer" });
      await call("delete", `/v1/members/${vw.userId}`, a1, org);
      const text = JSON.stringify(await auditRows(org));
      for (const person of everyone) {
        expect(text).not.toContain(person.email);
      }
      expect(text).not.toContain("@");
      expect(text).not.toContain("Person ");
    });

    it("a refused change (403, 404, 409, 400) writes no audit row", async () => {
      const org = await newOrg([
        [a1, "admin"],
        [vw, "viewer"],
      ]);
      await call("patch", `/v1/members/${vw.userId}`, vw, org, { role: "admin" }); // 403
      await call("delete", `/v1/members/${outsider.userId}`, a1, org); // 404
      await call("delete", `/v1/members/${a1.userId}`, a1, org); // 409
      await call("patch", `/v1/members/${vw.userId}`, a1, org, { role: "king" }); // 400
      expect(await apiAudit(org)).toEqual([]);
    });

    it.each([
      ["member.role_changed", "patch"],
      ["member.removed", "delete"],
    ] as const)(
      "if the %s audit row cannot be written, the change is rolled back (500)",
      async (action, method) => {
        const org = await standardOrg();
        const name = `test_block_${action.replace(".", "_")}`;
        await h.fx.admin(
          `alter table ps_app.audit_log add constraint ${name} check (action <> '${action}') not valid`,
        );
        try {
          const res =
            method === "patch"
              ? await call("patch", `/v1/members/${pm.userId}`, a1, org, { role: "viewer" })
              : await call("delete", `/v1/members/${pm.userId}`, a1, org);
          expect(res.status).toBe(500);
          expect(errorOf(res).code).toBe("internal");
        } finally {
          await h.fx.admin(`alter table ps_app.audit_log drop constraint ${name}`);
        }
        expect(await roleOf(org, pm)).toBe("program_manager");
        expect(await apiAudit(org)).toEqual([]);
      },
    );

    it("if the audit row of a revoked invitation cannot be written, the demotion and the revocations are rolled back", async () => {
      const org = await standardOrg();
      const invitation = await addInvitation(org, a2);
      const name = "test_block_revoked_creator";
      await h.fx.admin(
        `alter table ps_app.audit_log add constraint ${name} check (action <> 'invitation.revoked_creator_lost_admin') not valid`,
      );
      try {
        const res = await call("patch", `/v1/members/${a2.userId}`, a1, org, { role: "viewer" });
        expect(res.status).toBe(500);
      } finally {
        await h.fx.admin(`alter table ps_app.audit_log drop constraint ${name}`);
      }
      expect(await roleOf(org, a2)).toBe("admin");
      expect(await previewRows(invitation.hash)).toBe(1);
      expect(await apiAudit(org)).toEqual([]);
    });
  });

  describe("invitations of an Admin who is removed or demoted", () => {
    it("demoting an Admin revokes the pending invitations they created, with audit rows, and nobody else's", async () => {
      const org = await standardOrg();
      const mine = [
        await addInvitation(org, a2),
        await addInvitation(org, a2, { role: "finance" }),
      ];
      const alreadyRevoked = await addInvitation(org, a2, { revoked: true });
      const others = await addInvitation(org, a1);
      const byPm = await addInvitation(org, pm);
      for (const inv of [...mine, others, byPm]) expect(await previewRows(inv.hash)).toBe(1);
      const revokedAtBefore = (
        await h.fx.admin<{ revoked_at: string }>(
          "select revoked_at::text from ps_app.invitations where id = $1",
          [alreadyRevoked.id],
        )
      ).rows[0]?.revoked_at;

      const res = await call("patch", `/v1/members/${a2.userId}`, a1, org, {
        role: "program_manager",
      });
      expect(res.status).toBe(200);

      for (const inv of mine) expect(await previewRows(inv.hash)).toBe(0);
      expect(await previewRows(others.hash)).toBe(1);
      expect(await previewRows(byPm.hash)).toBe(1);
      const after = await h.fx.admin<{ id: string; revoked_at: string | null }>(
        "select id, revoked_at::text from ps_app.invitations where organization_id = $1",
        [org],
      );
      const revoked = new Map(after.rows.map((r) => [r.id, r.revoked_at]));
      expect(revoked.get(alreadyRevoked.id)).toBe(revokedAtBefore); // untouched
      expect(revoked.get(others.id)).toBeNull();
      expect(revoked.get(byPm.id)).toBeNull();

      const rows = await apiAudit(org);
      const lost = rows.filter((r) => r.action === "invitation.revoked_creator_lost_admin");
      expect(lost.map((r) => r.entity_id).sort()).toEqual(mine.map((m) => m.id).sort());
      for (const row of lost) {
        expect(row.actor_user_id).toBe(a1.userId);
        expect(row.entity_type).toBe("invitation");
        expect(row.before).toMatchObject({ created_by_user_id: a2.userId });
        expect(Object.keys(row.after ?? {}).sort()).toEqual(["invitation_id", "revoked_at"]);
      }
      const changed = rows.find((r) => r.action === "member.role_changed");
      expect(changed?.after).toMatchObject({ role: "program_manager", invitations_revoked: 2 });
      expect(rows).toHaveLength(3);
    });

    it("removing an Admin revokes their invitations and cancels their open reset links, and says how many", async () => {
      const org = await standardOrg();
      const invitation = await addInvitation(org, a2);
      const memberId = await membershipId(org, a2);
      await seedResetLink(h.fx, org, memberId); // open
      await seedResetLink(h.fx, org, memberId); // open
      const used = await seedResetLink(h.fx, org, memberId);
      await h.fx.admin("update ps_app.reset_links set used_at = now() where id = $1", [used]);

      expect((await call("delete", `/v1/members/${a2.userId}`, a1, org)).status).toBe(204);

      expect(await previewRows(invitation.hash)).toBe(0);
      expect(await roleOf(org, a2)).toBeNull();
      const links = await h.fx.admin("select 1 from ps_app.reset_links where membership_id = $1", [
        memberId,
      ]);
      expect(links.rows).toHaveLength(0); // the rows follow the membership (ON DELETE CASCADE, migration 0006)
      const removed = (await apiAudit(org)).find((r) => r.action === "member.removed");
      // Changed with P1-09 fixes: an Admin target also reports the links THEY created (none here), and each of the two
      // open links for them has its own `reset_link.cancelled` row, written before the cascade deleted the rows.
      expect(removed?.after).toEqual({
        invitations_revoked: 1,
        reset_links_cancelled: 2,
        reset_links_cancelled_as_creator: 0,
      });
      const cancelledRows = (await apiAudit(org)).filter(
        (r) => r.action === "reset_link.cancelled",
      );
      expect(cancelledRows).toHaveLength(2);
      for (const row of cancelledRows) {
        expect(row.after).toMatchObject({ reason: "member_removed", membership_id: memberId });
        expect(row.actor_user_id).toBe(a1.userId);
      }
      expect(
        (await apiAudit(org)).filter((r) => r.action === "invitation.revoked_creator_lost_admin"),
      ).toHaveLength(1);
    });

    it("an Admin who demotes or removes themselves loses their invitations too, when another Admin remains", async () => {
      const org = await standardOrg();
      const first = await addInvitation(org, a2);
      expect(
        (await call("patch", `/v1/members/${a2.userId}`, a2, org, { role: "viewer" })).status,
      ).toBe(200);
      expect(await previewRows(first.hash)).toBe(0);
      expect(await roleOf(org, a2)).toBe("viewer");

      const org2 = await standardOrg();
      const second = await addInvitation(org2, a2);
      expect((await call("delete", `/v1/members/${a2.userId}`, a2, org2)).status).toBe(204);
      expect(await previewRows(second.hash)).toBe(0);
      expect(await roleOf(org2, a2)).toBeNull();
      // And they are out on the next request.
      expect((await call("get", "/v1/organization", a2, org2)).status).toBe(404);
    });

    it("changing a non-Admin touches no invitation", async () => {
      const org = await standardOrg();
      const invitation = await addInvitation(org, pm); // a Program Manager cannot create one now, but could in the past
      await call("patch", `/v1/members/${pm.userId}`, a1, org, { role: "finance" });
      await call("delete", `/v1/members/${pm.userId}`, a1, org);
      expect(await previewRows(invitation.hash)).toBe(1);
      expect((await apiAudit(org)).some((r) => r.action.startsWith("invitation."))).toBe(false);
    });

    it("promoting to Admin revokes nothing and records no count", async () => {
      const org = await standardOrg();
      const invitation = await addInvitation(org, a1);
      await call("patch", `/v1/members/${vw.userId}`, a1, org, { role: "admin" });
      expect(await previewRows(invitation.hash)).toBe(1);
      const row = (await apiAudit(org)).find((r) => r.action === "member.role_changed");
      expect(Object.keys(row?.after ?? {}).sort()).toEqual(["membership_id", "role", "user_id"]);
    });
  });

  describe("the last Admin", () => {
    it("the only Admin can neither remove nor demote themselves (409 last_admin), and nothing changes", async () => {
      const org = await newOrg([
        [a1, "admin"],
        [vw, "viewer"],
      ]);
      const invitation = await addInvitation(org, a1);
      for (const res of [
        await call("delete", `/v1/members/${a1.userId}`, a1, org),
        await call("patch", `/v1/members/${a1.userId}`, a1, org, { role: "viewer" }),
      ]) {
        expect(res.status).toBe(409);
        expect(errorOf(res).code).toBe("last_admin");
      }
      expect(await roleOf(org, a1)).toBe("admin");
      expect(await previewRows(invitation.hash)).toBe(1);
      expect(await apiAudit(org)).toEqual([]);
    });

    it("with two Admins one can leave, and then the other cannot", async () => {
      const org = await newOrg([
        [a1, "admin"],
        [a2, "admin"],
      ]);
      expect(
        (await call("patch", `/v1/members/${a1.userId}`, a1, org, { role: "viewer" })).status,
      ).toBe(200);
      const res = await call("patch", `/v1/members/${a2.userId}`, a2, org, { role: "finance" });
      expect(res.status).toBe(409);
      expect(await adminCount(org)).toBe(1);
    });

    it("an Admin may demote the other Admin and then is the only one left", async () => {
      const org = await newOrg([
        [a1, "admin"],
        [a2, "admin"],
      ]);
      expect((await call("delete", `/v1/members/${a2.userId}`, a1, org)).status).toBe(204);
      expect((await call("delete", `/v1/members/${a1.userId}`, a1, org)).status).toBe(409);
    });
  });

  describe("simultaneous changes cannot remove the last Admins", () => {
    const REPS = 20;
    const race = async (
      org: string,
      first: () => ReturnType<typeof call>,
      second: () => ReturnType<typeof call>,
    ) => {
      const [x, y] = await Promise.all([first().then((r) => r), second().then((r) => r)]);
      return [x.status, y.status] as const;
    };
    const successes = (statuses: readonly number[]) =>
      statuses.filter((s) => s === 200 || s === 204).length;

    it("deterministic: two Admins remove each other while both requests wait for the Admin lock", async () => {
      const org = await newOrg([
        [a1, "admin"],
        [a2, "admin"],
      ]);
      let release!: () => void;
      let locked!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const holder = lockAdmins(org, hold, locked);
      await isLocked;
      // Both pass the session and membership checks (both are Admins now) and then block at the lock.
      const one = call("delete", `/v1/members/${a2.userId}`, a1, org).then((r) => r);
      const two = call("delete", `/v1/members/${a1.userId}`, a2, org).then((r) => r);
      await waitForLockWaiters(2);
      release();
      await holder;
      const statuses = [(await one).status, (await two).status];
      expect(successes(statuses)).toBe(1);
      // The loser's own membership is gone by the time it holds the lock: 404 (never a second removal).
      expect(statuses.filter((s) => s !== 204)).toEqual([404]);
      expect(await adminCount(org)).toBe(1);
      expect((await apiAudit(org)).filter((r) => r.action === "member.removed")).toHaveLength(1);
    });

    it("deterministic: two Admins demote each other while both requests wait for the Admin lock", async () => {
      const org = await newOrg([
        [a1, "admin"],
        [a2, "admin"],
      ]);
      let release!: () => void;
      let locked!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const holder = lockAdmins(org, hold, locked);
      await isLocked;
      const one = call("patch", `/v1/members/${a2.userId}`, a1, org, { role: "viewer" }).then(
        (r) => r,
      );
      const two = call("patch", `/v1/members/${a1.userId}`, a2, org, { role: "viewer" }).then(
        (r) => r,
      );
      await waitForLockWaiters(2);
      release();
      await holder;
      const statuses = [(await one).status, (await two).status];
      expect(successes(statuses)).toBe(1);
      // The loser was demoted before it got the lock, so it may not change roles any more: 403.
      expect(statuses.filter((s) => s !== 200)).toEqual([403]);
      expect(await adminCount(org)).toBe(1);
    });

    it("deterministic: with the sole remaining Admin leaving at the same time as another removal, the guard answers 409", async () => {
      // Two Admins, and each of the two requests removes ITSELF. Whoever gets the lock second is the last Admin.
      const org = await newOrg([
        [a1, "admin"],
        [a2, "admin"],
      ]);
      let release!: () => void;
      let locked!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const holder = lockAdmins(org, hold, locked);
      await isLocked;
      const one = call("delete", `/v1/members/${a1.userId}`, a1, org).then((r) => r);
      const two = call("delete", `/v1/members/${a2.userId}`, a2, org).then((r) => r);
      await waitForLockWaiters(2);
      release();
      await holder;
      const statuses = [(await one).status, (await two).status].sort();
      expect(statuses).toEqual([204, 409]);
      expect(await adminCount(org)).toBe(1);
    });

    it(`${REPS} rounds: each removes the other`, async () => {
      for (let i = 0; i < REPS; i++) {
        const org = await newOrg([
          [a1, "admin"],
          [a2, "admin"],
        ]);
        const statuses = await race(
          org,
          () => call("delete", `/v1/members/${a2.userId}`, a1, org),
          () => call("delete", `/v1/members/${a1.userId}`, a2, org),
        );
        expect(successes(statuses), `round ${i}: ${statuses.join(",")}`).toBe(1);
        expect(statuses.filter((s) => s !== 204)[0]).toBeOneOf([404, 409]);
        expect(await adminCount(org)).toBe(1);
      }
    });

    it(`${REPS} rounds: each demotes the other`, async () => {
      for (let i = 0; i < REPS; i++) {
        const org = await newOrg([
          [a1, "admin"],
          [a2, "admin"],
        ]);
        const statuses = await race(
          org,
          () => call("patch", `/v1/members/${a2.userId}`, a1, org, { role: "viewer" }),
          () => call("patch", `/v1/members/${a1.userId}`, a2, org, { role: "finance" }),
        );
        expect(successes(statuses), `round ${i}: ${statuses.join(",")}`).toBe(1);
        expect(statuses.filter((s) => s !== 200)[0]).toBeOneOf([403, 409]);
        expect(await adminCount(org)).toBe(1);
      }
    });

    it(`${REPS} rounds: one removes while the other demotes`, async () => {
      for (let i = 0; i < REPS; i++) {
        const org = await newOrg([
          [a1, "admin"],
          [a2, "admin"],
        ]);
        const statuses = await race(
          org,
          () => call("delete", `/v1/members/${a2.userId}`, a1, org),
          () => call("patch", `/v1/members/${a1.userId}`, a2, org, { role: "viewer" }),
        );
        expect(successes(statuses), `round ${i}: ${statuses.join(",")}`).toBe(1);
        expect(statuses.filter((s) => s !== 200 && s !== 204)[0]).toBeOneOf([403, 404, 409]);
        expect(await adminCount(org)).toBe(1);
      }
    });

    it(`${REPS} rounds: three Admins, all three leave at once, one stays`, async () => {
      for (let i = 0; i < REPS; i++) {
        const org = await newOrg([
          [a1, "admin"],
          [a2, "admin"],
          [a3, "admin"],
        ]);
        const results = await Promise.all(
          [a1, a2, a3].map((who) =>
            call("delete", `/v1/members/${who.userId}`, who, org).then((r) => r.status),
          ),
        );
        expect(successes(results), `round ${i}: ${results.join(",")}`).toBe(2);
        expect(await adminCount(org)).toBe(1);
      }
    });
  });

  describe("cookies (CSRF) and logs", () => {
    it("a cookie request that changes data needs a trusted Origin; a bearer request does not", async () => {
      const org = await standardOrg();
      const noOrigin = await request(h.app)
        .patch(`/v1/members/${pm.userId}`)
        .set("Cookie", a1.cookie)
        .set(ORGANIZATION_HEADER, org)
        .send({ role: "viewer" });
      expect(noOrigin.status).toBe(403);
      expect(errorOf(noOrigin).code).toBe("origin_not_allowed");
      const evil = await request(h.app)
        .delete(`/v1/members/${pm.userId}`)
        .set("Cookie", a1.cookie)
        .set("Origin", "https://evil.example.test")
        .set(ORGANIZATION_HEADER, org);
      expect(evil.status).toBe(403);
      expect(await roleOf(org, pm)).toBe("program_manager");

      const ok = await request(h.app)
        .patch(`/v1/members/${pm.userId}`)
        .set("Cookie", a1.cookie)
        .set("Origin", trustedOrigin)
        .set(ORGANIZATION_HEADER, org)
        .send({ role: "viewer" });
      expect(ok.status).toBe(200);
      expect(await roleOf(org, pm)).toBe("viewer");
      // GET with a cookie needs no Origin.
      const read = await request(h.app).get("/v1/me").set("Cookie", a1.cookie);
      expect(read.status).toBe(200);
    });

    it("responses are not cached and carry no referrer", async () => {
      const org = await standardOrg();
      const res = await call("get", "/v1/members", a1, org);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
    });

    it("no log line holds an email address, a bearer token or a cookie", () => {
      const log = h.rawLog();
      for (const person of everyone) {
        expect(log).not.toContain(person.email);
        expect(log).not.toContain(person.bearer);
        expect(log).not.toContain(person.cookie);
      }
      expect(log).not.toMatch(/[A-Za-z0-9._-]+@example\.test/);
    });
  });
});
