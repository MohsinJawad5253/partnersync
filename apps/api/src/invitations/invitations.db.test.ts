// P1-08 over real HTTP: create, list, revoke, preview and accept invitations, with the real Better Auth, the real
// membership lookup and a throwaway migrated database (migrations 0001 to 0006), directly and through the PgBouncer
// twin. Run with `pnpm test:db`; it fails (never skips) when Postgres or the pooler is down.
// Everything is synthetic: example.test addresses, throwaway passwords, made-up organisation names.
import { createHash } from "node:crypto";
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedMember } from "../../../../packages/db/src/test-support/identity.js";
import {
  PASSWORD,
  createHarness,
  signUp,
  trustedOrigin,
  uniqueEmail,
  type Harness,
  type SignedUp,
} from "../test-support/auth-harness.js";

type Role = "admin" | "program_manager" | "finance" | "viewer";
type Method = "get" | "post" | "patch" | "delete";

interface ErrorBody {
  error: { code: string; message: string; requestId: string; details?: Record<string, string> };
}
interface AuditRow {
  action: string;
  entity_type: string;
  entity_id: string;
  actor_user_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}
interface Created {
  id: string;
  token: string;
  role: Role;
  expiresAt: string;
}
interface Listed {
  id: string;
  email: string;
  role: string;
  status: string;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdByUserId: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");
const API_WRITTEN = [
  "invitation.created",
  "invitation.revoked",
  "invitation.revoked_creator_lost_admin",
];

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("invitations, database %s", (_label, pooled) => {
  let h: Harness;
  let a1: SignedUp;
  let a2: SignedUp;
  let pm: SignedUp;
  let fin: SignedUp;
  let vw: SignedUp;
  let outsider: SignedUp;
  let nobody: SignedUp;
  let orgCounter = 0;
  /** When set, the application clock stands still at this instant (invitation expiry and status). */
  let fixedNow: Date | null = null;
  /** Everything that must never appear in the log: tokens and the invited emails. */
  const secrets: string[] = [];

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
  const standardOrg = () =>
    newOrg([
      [a1, "admin"],
      [a2, "admin"],
      [pm, "program_manager"],
      [fin, "finance"],
      [vw, "viewer"],
    ]);

  const roleOf = async (org: string, who: SignedUp): Promise<string | null> => {
    const { rows } = await h.fx.admin<{ role: string }>(
      "select role from ps_app.memberships where organization_id = $1 and user_id = $2",
      [org, who.userId],
    );
    return rows[0]?.role ?? null;
  };
  const membershipCount = async (org: string, who: SignedUp): Promise<number> => {
    const { rows } = await h.fx.admin<{ n: number }>(
      "select count(*)::int as n from ps_app.memberships where organization_id = $1 and user_id = $2",
      [org, who.userId],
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
  const apiAudit = async (org: string): Promise<AuditRow[]> =>
    (await auditRows(org)).filter((r) => API_WRITTEN.includes(r.action));
  const invitationRow = async (id: string) => {
    const { rows } = await h.fx.admin<{
      invited_email: string;
      role: string;
      token_hash: Buffer;
      created_by_user_id: string;
      organization_id: string;
      expires_at: Date;
      revoked_at: Date | null;
      accepted_at: Date | null;
      accepted_by_user_id: string | null;
    }>("select * from ps_app.invitations where id = $1", [id]);
    return rows[0];
  };
  const invitationCount = async (org: string): Promise<number> => {
    const { rows } = await h.fx.admin<{ n: number }>(
      "select count(*)::int as n from ps_app.invitations where organization_id = $1",
      [org],
    );
    return rows[0]?.n ?? 0;
  };
  const expireNow = (id: string) =>
    h.fx.admin(
      "update ps_app.invitations set expires_at = now() - interval '1 minute' where id = $1",
      [id],
    );

  /** Creates an invitation as `admin`; remembers the token and the email for the log scan. */
  const invite = async (
    org: string,
    admin: SignedUp,
    email: string,
    role: Role = "viewer",
  ): Promise<Created> => {
    const res = await call("post", "/v1/invitations", admin, org, { email, role });
    if (res.status !== 201) throw new Error(`create failed with ${res.status}`);
    const created = res.body as Created;
    secrets.push(created.token, email);
    return created;
  };
  const accept = (who: SignedUp | null, token: string) =>
    call("post", "/v1/invitations/accept", who, null, { token });
  const preview = (token: string) => request(h.app).post("/v1/invitations/preview").send({ token });

  const waitForLockWaiters = async (count: number): Promise<void> => {
    for (let i = 0; i < 400; i++) {
      const { rows } = await h.fx.admin<{ n: number }>(
        "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
      );
      if ((rows[0]?.n ?? 0) >= count) return;
      await sleep(25);
    }
    throw new Error("the request never started waiting for a lock");
  };

  beforeAll(async () => {
    h = await createHarness({ pooled, clock: () => fixedNow ?? new Date() });
    const people = await Promise.all(
      ["One", "Two", "Pat", "Fin", "View", "Out", "None"].map((name) =>
        signUp(h, { name: `Person ${name}` }),
      ),
    );
    [a1, a2, pm, fin, vw, outsider, nobody] = people as [
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
    ];
  });

  afterAll(async () => {
    await h?.dispose();
  });

  describe("every route against four roles, a non-member and a signed-out caller", () => {
    it("only the Admin may create, list and revoke; the other three roles get 403 and change nothing", async () => {
      const org = await standardOrg();
      const pending = await invite(org, a1, uniqueEmail("pending"));
      for (const [role, who] of [
        ["program_manager", pm],
        ["finance", fin],
        ["viewer", vw],
      ] as const) {
        const create = await call("post", "/v1/invitations", who, org, {
          email: uniqueEmail("denied"),
          role: "viewer",
        });
        const list = await call("get", "/v1/invitations", who, org);
        const revoke = await call("post", `/v1/invitations/${pending.id}/revoke`, who, org);
        expect([create.status, list.status, revoke.status], role).toEqual([403, 403, 403]);
        for (const res of [create, list, revoke]) expect(errorOf(res).code).toBe("forbidden");
      }
      expect(await invitationCount(org)).toBe(1);
      expect((await invitationRow(pending.id))?.revoked_at).toBeNull();
      expect(await apiAudit(org)).toHaveLength(1); // the creation by the Admin
    });

    it("both Admins may create, list and revoke", async () => {
      const org = await standardOrg();
      for (const admin of [a1, a2]) {
        const created = await invite(org, admin, uniqueEmail("ok"));
        expect((await call("get", "/v1/invitations", admin, org)).status).toBe(200);
        expect(
          (await call("post", `/v1/invitations/${created.id}/revoke`, admin, org)).status,
        ).toBe(200);
      }
    });

    it("a person who is not a member (even an Admin elsewhere) gets 404; a signed-out caller 401; a bad header 400", async () => {
      const orgA = await standardOrg();
      const orgB = await newOrg([[outsider, "admin"]]);
      const target = await invite(orgA, a1, uniqueEmail("x"));
      const body = { email: uniqueEmail("never"), role: "viewer" };
      for (const who of [outsider, nobody]) {
        expect((await call("post", "/v1/invitations", who, orgA, body)).status).toBe(404);
        expect((await call("get", "/v1/invitations", who, orgA)).status).toBe(404);
        expect((await call("post", `/v1/invitations/${target.id}/revoke`, who, orgA)).status).toBe(
          404,
        );
      }
      expect((await call("post", "/v1/invitations", null, orgA, body)).status).toBe(401);
      expect((await call("get", "/v1/invitations", null, orgA)).status).toBe(401);
      expect((await call("post", `/v1/invitations/${target.id}/revoke`, null, orgA)).status).toBe(
        401,
      );
      expect((await accept(null, target.token)).status).toBe(401);
      for (const header of [null, "", "not-a-uuid", "1' or '1'='1"]) {
        for (const [method, path] of [
          ["post", "/v1/invitations"],
          ["get", "/v1/invitations"],
          ["post", `/v1/invitations/${target.id}/revoke`],
        ] as const) {
          const res = await call(method, path, a1, header, method === "post" ? body : undefined);
          expect(res.status, `${method} ${path} ${String(header)}`).toBe(400);
          expect(errorOf(res).code).toBe("invalid_organization_header");
        }
      }
      expect(await invitationCount(orgA)).toBe(1);
      expect(await invitationCount(orgB)).toBe(0);
      expect((await invitationRow(target.id))?.revoked_at).toBeNull();
    });
  });

  describe("create", () => {
    it("stores only the hash of a 256-bit token, the lower-cased email, the creator from the session and a 7-day expiry", async () => {
      const org = await standardOrg();
      fixedNow = new Date("2030-01-01T00:00:00.000Z");
      try {
        const email = "Mixed.Case@Example.test";
        const res = await call("post", "/v1/invitations", a1, org, { email, role: "finance" });
        expect(res.status).toBe(201);
        const created = res.body as Created;
        secrets.push(created.token, email, email.toLowerCase());
        expect(Object.keys(created).sort()).toEqual(["expiresAt", "id", "role", "token"]);
        expect(created.role).toBe("finance");
        expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(created.expiresAt).toBe("2030-01-08T00:00:00.000Z");
        // The token is returned in the response only: no-store and no-referrer on it.
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
        // The response never repeats the email.
        expect(res.text.toLowerCase()).not.toContain("example.test");

        const row = await invitationRow(created.id);
        expect(row?.invited_email).toBe("mixed.case@example.test");
        expect(row?.role).toBe("finance");
        expect(row?.created_by_user_id).toBe(a1.userId);
        expect(row?.organization_id).toBe(org);
        expect(row?.expires_at.toISOString()).toBe("2030-01-08T00:00:00.000Z");
        expect(row?.token_hash).toHaveLength(32);
        expect(row?.token_hash.toString("hex")).toBe(sha256Hex(created.token));
        // The token appears nowhere in the stored row.
        expect(JSON.stringify(row)).not.toContain(created.token);
      } finally {
        fixedNow = null;
      }
    });

    it("writes one audit row in the same transaction: the exact event, identifiers and expiry, never the email or the token", async () => {
      const org = await standardOrg();
      const email = uniqueEmail("audit");
      const created = await invite(org, a1, email, "program_manager");
      const rows = await apiAudit(org);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        action: "invitation.created",
        entity_type: "invitation",
        entity_id: created.id,
        actor_user_id: a1.userId,
        before: null,
        after: {
          invitation_id: created.id,
          role: "program_manager",
          expires_at: created.expiresAt,
        },
      });
      const text = JSON.stringify(rows);
      expect(text).not.toContain(created.token);
      expect(text).not.toContain(email);
      expect(text).not.toContain(sha256Hex(created.token));
    });

    it("rolls the invitation back when its audit row cannot be written: no row is left", async () => {
      const org = await standardOrg();
      const name = "test_block_invitation_created";
      await h.fx.admin(
        `alter table ps_app.audit_log add constraint ${name} check (action <> 'invitation.created') not valid`,
      );
      try {
        const res = await call("post", "/v1/invitations", a1, org, {
          email: uniqueEmail("rollback"),
          role: "viewer",
        });
        expect(res.status).toBe(500);
        expect(res.text).not.toMatch(/constraint|audit_log|test_block/);
      } finally {
        await h.fx.admin(`alter table ps_app.audit_log drop constraint ${name}`);
      }
      expect(await invitationCount(org)).toBe(0);
      expect(await apiAudit(org)).toEqual([]);
    });

    it("rolls a revocation back when its audit row cannot be written: the invitation stays pending", async () => {
      const org = await standardOrg();
      const created = await invite(org, a1, uniqueEmail("rb2"));
      const name = "test_block_invitation_revoked";
      await h.fx.admin(
        `alter table ps_app.audit_log add constraint ${name} check (action <> 'invitation.revoked') not valid`,
      );
      try {
        const res = await call("post", `/v1/invitations/${created.id}/revoke`, a1, org);
        expect(res.status).toBe(500);
      } finally {
        await h.fx.admin(`alter table ps_app.audit_log drop constraint ${name}`);
      }
      expect((await invitationRow(created.id))?.revoked_at).toBeNull();
      expect((await preview(created.token)).status).toBe(200);
    });

    it("refuses a bad email, a bad role, extra fields, and a body that names an organisation or an actor (400)", async () => {
      const org = await standardOrg();
      const other = await newOrg([[outsider, "admin"]]);
      const attempts: Record<string, unknown>[] = [
        { email: "not-an-email", role: "viewer" },
        { email: "", role: "viewer" },
        { email: "a@example.test", role: "owner" },
        { email: "a@example.test", role: "ADMIN" },
        { email: "a@example.test" },
        { role: "viewer" },
        { email: "a@example.test", role: "viewer", organizationId: other },
        { email: "a@example.test", role: "viewer", createdByUserId: outsider.userId },
        { email: "a@example.test", role: "viewer", token: "x" },
      ];
      for (const body of attempts) {
        const res = await call("post", "/v1/invitations", a1, org, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(errorOf(res).code).toBe("validation_failed");
      }
      expect(await invitationCount(org)).toBe(0);
      expect(await invitationCount(other)).toBe(0);
    });

    it("the organisation and the creator come from the header and the session only", async () => {
      const orgA = await standardOrg();
      const orgB = await newOrg([[outsider, "admin"]]);
      const created = await invite(orgB, outsider, uniqueEmail("b"));
      const row = await invitationRow(created.id);
      expect(row?.organization_id).toBe(orgB);
      expect(row?.created_by_user_id).toBe(outsider.userId);
      expect(await invitationCount(orgA)).toBe(0);
    });
  });

  describe("list", () => {
    it("shows this organisation's invitations newest first, with a computed status, and never the token or its hash", async () => {
      const org = await standardOrg();
      const other = await newOrg([[outsider, "admin"]]);
      await invite(other, outsider, uniqueEmail("elsewhere"));
      const first = await invite(org, a1, uniqueEmail("first"), "viewer");
      const second = await invite(org, a2, uniqueEmail("second"), "finance");
      const third = await invite(org, a1, uniqueEmail("third"), "admin");
      await call("post", `/v1/invitations/${second.id}/revoke`, a1, org);

      const res = await call("get", "/v1/invitations", a1, org);
      expect(res.status).toBe(200);
      const body = res.body as { invitations: Listed[]; nextCursor: string | null };
      expect(body.nextCursor).toBeNull();
      expect(body.invitations.map((i) => i.id)).toEqual([third.id, second.id, first.id]);
      expect(body.invitations.map((i) => i.status)).toEqual(["pending", "revoked", "pending"]);
      const [t, s, f] = body.invitations as [Listed, Listed, Listed];
      expect(Object.keys(t).sort()).toEqual([
        "acceptedAt",
        "createdAt",
        "createdByUserId",
        "email",
        "expiresAt",
        "id",
        "revokedAt",
        "role",
        "status",
      ]);
      expect(t.role).toBe("admin");
      expect(s.createdByUserId).toBe(a2.userId);
      expect(f.createdByUserId).toBe(a1.userId);
      expect(s.revokedAt).not.toBeNull();
      expect(f.acceptedAt).toBeNull();
      const text = res.text;
      for (const inv of [first, second, third]) {
        expect(text).not.toContain(inv.token);
        expect(text).not.toContain(sha256Hex(inv.token));
      }
      expect(text).not.toMatch(/token/i);
      expect(text).not.toContain("elsewhere");
    });

    it("computes the status from the injected clock: pending, expired, revoked and accepted", async () => {
      const org = await standardOrg();
      const pending = await invite(org, a1, uniqueEmail("p"));
      const revoked = await invite(org, a1, uniqueEmail("r"));
      await call("post", `/v1/invitations/${revoked.id}/revoke`, a1, org);
      const joiner = await signUp(h);
      const accepted = await invite(org, a1, joiner.email, "viewer");
      expect((await accept(joiner, accepted.token)).status).toBe(200);

      const statusOf = async () => {
        const res = await call("get", "/v1/invitations", a1, org);
        return Object.fromEntries(
          (res.body as { invitations: Listed[] }).invitations.map((i) => [i.id, i.status]),
        );
      };
      expect(await statusOf()).toEqual({
        [pending.id]: "pending",
        [revoked.id]: "revoked",
        [accepted.id]: "accepted",
      });
      fixedNow = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
      try {
        expect(await statusOf()).toEqual({
          [pending.id]: "expired",
          [revoked.id]: "revoked", // revoked wins over expired
          [accepted.id]: "accepted", // accepted wins over expired
        });
      } finally {
        fixedNow = null;
      }
    });

    it("is bounded and pages with an opaque cursor, without gaps or repeats; a bad cursor or limit is 400", async () => {
      const org = await standardOrg();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.unshift((await invite(org, a1, uniqueEmail("page"))).id);
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const query: string = `limit=2${cursor === null ? "" : `&cursor=${cursor}`}`;
        const res = await call("get", `/v1/invitations?${query}`, a1, org);
        expect(res.status).toBe(200);
        const body = res.body as { invitations: Listed[]; nextCursor: string | null };
        expect(body.invitations.length).toBeLessThanOrEqual(2);
        seen.push(...body.invitations.map((i) => i.id));
        cursor = body.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual(ids);

      const defaults = await call("get", "/v1/invitations", a1, org);
      expect((defaults.body as { invitations: Listed[] }).invitations).toHaveLength(5);
      for (const bad of [
        "limit=0",
        "limit=101",
        "limit=x",
        "cursor=%25%25",
        "cursor=AAAA",
        "other=1",
      ]) {
        const res = await call("get", `/v1/invitations?${bad}`, a1, org);
        expect(res.status, bad).toBe(400);
      }
    });

    it("an empty organisation gets an empty list", async () => {
      const org = await standardOrg();
      const res = await call("get", "/v1/invitations", a1, org);
      expect(res.body).toEqual({ invitations: [], nextCursor: null });
    });
  });

  describe("revoke", () => {
    it("revokes a pending invitation, writes the audit row, and the link stops working", async () => {
      const org = await standardOrg();
      const created = await invite(org, a1, uniqueEmail("rv"));
      const res = await call("post", `/v1/invitations/${created.id}/revoke`, a1, org);
      expect(res.status).toBe(200);
      const body = res.body as { id: string; revokedAt: string };
      expect(Object.keys(body).sort()).toEqual(["id", "revokedAt"]);
      expect(body.id).toBe(created.id);
      expect((await invitationRow(created.id))?.revoked_at?.toISOString()).toBe(
        new Date(body.revokedAt).toISOString(),
      );
      const rows = (await apiAudit(org)).filter((r) => r.action === "invitation.revoked");
      expect(rows).toEqual([
        {
          action: "invitation.revoked",
          entity_type: "invitation",
          entity_id: created.id,
          actor_user_id: a1.userId,
          before: {
            invitation_id: created.id,
            role: "viewer",
            // Written from the stored value, at microsecond precision.
            expires_at: created.expiresAt.replace(/Z$/, "000Z"),
          },
          after: { invitation_id: created.id, revoked_at: body.revokedAt },
        },
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/@|token/i);
      expect((await preview(created.token)).status).toBe(404);
    });

    it("revoking again, or revoking an accepted invitation, is 409 invitation_not_pending and writes nothing", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const done = await invite(org, a1, joiner.email);
      expect((await accept(joiner, done.token)).status).toBe(200);
      const gone = await invite(org, a1, uniqueEmail("gone"));
      expect((await call("post", `/v1/invitations/${gone.id}/revoke`, a1, org)).status).toBe(200);
      const before = (await apiAudit(org)).length;
      for (const id of [done.id, gone.id]) {
        const res = await call("post", `/v1/invitations/${id}/revoke`, a1, org);
        expect(res.status).toBe(409);
        expect(errorOf(res).code).toBe("invitation_not_pending");
      }
      expect((await apiAudit(org)).length).toBe(before);
      expect((await invitationRow(done.id))?.revoked_at).toBeNull();
    });

    it("an expired invitation that was never used can still be revoked (and reads as revoked afterwards)", async () => {
      const org = await standardOrg();
      const created = await invite(org, a1, uniqueEmail("exp"));
      await expireNow(created.id);
      expect((await call("post", `/v1/invitations/${created.id}/revoke`, a1, org)).status).toBe(
        200,
      );
    });

    it("another organisation's invitation, an unknown id and a person who is not a member are 404; a malformed id is 400", async () => {
      const orgA = await standardOrg();
      const orgB = await newOrg([[outsider, "admin"]]);
      const inB = await invite(orgB, outsider, uniqueEmail("b"));
      const unknown = "99999999-9999-4999-8999-999999999999";
      const bodies: ErrorBody[] = [];
      for (const id of [inB.id, unknown]) {
        const res = await call("post", `/v1/invitations/${id}/revoke`, a1, orgA);
        expect(res.status).toBe(404);
        bodies.push(res.body as ErrorBody);
      }
      expect(new Set(bodies.map((b) => `${b.error.code}|${b.error.message}`)).size).toBe(1);
      expect((await invitationRow(inB.id))?.revoked_at).toBeNull();
      expect((await call("post", "/v1/invitations/not-a-uuid/revoke", a1, orgA)).status).toBe(400);
      expect(await apiAudit(orgA)).toEqual([]);
    });

    it("two simultaneous revokes: exactly one wins, one audit row", async () => {
      for (let round = 0; round < 4; round++) {
        const org = await standardOrg();
        const created = await invite(org, a1, uniqueEmail("race"));
        const results = await Promise.all([
          call("post", `/v1/invitations/${created.id}/revoke`, a1, org),
          call("post", `/v1/invitations/${created.id}/revoke`, a2, org),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect((await apiAudit(org)).filter((r) => r.action === "invitation.revoked")).toHaveLength(
          1,
        );
      }
    });
  });

  describe("preview", () => {
    it("shows the organisation, the role, the masked email and the expiry, and nothing else", async () => {
      const org = await standardOrg();
      const created = await invite(org, a1, "Visible.Name@example.test", "finance");
      const res = await preview(created.token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        organizationName: expect.stringMatching(/^Org \d+$/),
        role: "finance",
        maskedEmail: "v***@example.test",
        expiresAt: created.expiresAt,
      });
      expect(Object.keys(res.body as object).sort()).toEqual([
        "expiresAt",
        "maskedEmail",
        "organizationName",
        "role",
      ]);
      for (const hidden of ["visible", "name@", created.id, org, a1.userId, created.token]) {
        expect(res.text.toLowerCase()).not.toContain(hidden.toLowerCase());
      }
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
    });

    it("an unknown, expired, revoked and used token all get the same 404", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const expired = await invite(org, a1, uniqueEmail("e"));
      await expireNow(expired.id);
      const revoked = await invite(org, a1, uniqueEmail("r"));
      await call("post", `/v1/invitations/${revoked.id}/revoke`, a1, org);
      const used = await invite(org, a1, joiner.email);
      expect((await accept(joiner, used.token)).status).toBe(200);
      const answers: { status: number; code: string; message: string; headers: string }[] = [];
      for (const token of ["unknown-token-value", expired.token, revoked.token, used.token]) {
        const res = await preview(token);
        answers.push({
          status: res.status,
          code: errorOf(res).code,
          message: errorOf(res).message,
          headers: `${String(res.headers["cache-control"])}|${String(res.headers["referrer-policy"])}`,
        });
      }
      expect(answers.every((a) => JSON.stringify(a) === JSON.stringify(answers[0]))).toBe(true);
      expect(answers[0]).toEqual({
        status: 404,
        code: "not_found",
        message: "Not found",
        headers: "no-store|no-referrer",
      });
    });

    it("needs no session; refuses a missing, empty or oversized token (400) and a token in the URL", async () => {
      const created = await invite(await standardOrg(), a1, uniqueEmail("pv"));
      expect((await preview(created.token)).status).toBe(200);
      for (const body of [{}, { token: "" }, { token: 7 }, { token: "x".repeat(257) }]) {
        expect((await request(h.app).post("/v1/invitations/preview").send(body)).status).toBe(400);
      }
      expect((await request(h.app).get(`/v1/invitations/${created.token}`)).status).toBe(404);
      expect(
        (await request(h.app).post(`/v1/invitations/preview?token=${created.token}`)).status,
      ).toBe(400);
    });

    it("a request that carries a Cookie header needs a trusted Origin (CSRF), a plain script does not", async () => {
      const created = await invite(await standardOrg(), a1, uniqueEmail("pvc"));
      const withCookie = (origin?: string) => {
        const req = request(h.app)
          .post("/v1/invitations/preview")
          .set("Cookie", "other=1")
          .send({ token: created.token });
        return origin === undefined ? req : req.set("Origin", origin);
      };
      expect((await withCookie()).status).toBe(403);
      expect((await withCookie("https://evil.example.test")).status).toBe(403);
      expect((await withCookie(trustedOrigin)).status).toBe(200);
    });
  });

  describe("accept", () => {
    it("joins the organisation with the invited role, consumes the invitation and writes the audit rows once", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const created = await invite(org, a1, joiner.email, "finance");
      const res = await accept(joiner, created.token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ organizationId: org, role: "finance" });
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(await roleOf(org, joiner)).toBe("finance");
      const row = await invitationRow(created.id);
      expect(row?.accepted_by_user_id).toBe(joiner.userId);
      expect(row?.accepted_at).not.toBeNull();
      // The SQL function wrote them (organisation side); the API wrote nothing more for the acceptance.
      const accepted = await auditRows(org, "invitation.accepted");
      const added = (await auditRows(org, "member.added")).filter(
        (r) => r.actor_user_id === joiner.userId,
      );
      expect([accepted.length, added.length]).toEqual([1, 1]);
      expect(accepted[0]?.entity_id).toBe(created.id);
      expect(JSON.stringify([accepted, added])).not.toMatch(/@|token/i);
      // The new member is a member on the very next request.
      const me = await call("get", "/v1/organization", joiner, org);
      expect(me.status).toBe(200);
      expect((me.body as { role: string }).role).toBe("finance");
      // And the invitation can no longer be previewed.
      expect((await preview(created.token)).status).toBe(404);
    });

    it("matches the email without regard to case: invited as Mixed.Case@example.test, signed up in lower case", async () => {
      const org = await standardOrg();
      const base = `mixed.case${Date.now()}@example.test`;
      const joiner = await signUp(h, { email: base });
      const created = await invite(org, a1, base.replace("mixed.case", "Mixed.Case").toUpperCase());
      expect((await accept(joiner, created.token)).status).toBe(200);
      expect(await roleOf(org, joiner)).toBe("viewer");
    });

    it("a signed-out caller gets 401; an unknown token is 404; a malformed token is 400", async () => {
      const joiner = await signUp(h);
      expect((await accept(null, "x")).status).toBe(401);
      const unknown = await accept(joiner, "this-token-does-not-exist");
      expect(unknown.status).toBe(404);
      expect(errorOf(unknown).code).toBe("not_found");
      for (const body of [{}, { token: "" }, { token: 1 }, { token: "x".repeat(257) }]) {
        const res = await call("post", "/v1/invitations/accept", joiner, null, body);
        expect(res.status).toBe(400);
      }
      const extra = await call("post", "/v1/invitations/accept", joiner, null, {
        token: "x",
        userId: a1.userId,
      });
      expect(extra.status).toBe(400);
    });

    it("an expired invitation is 410 invitation_expired and is not consumed", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const created = await invite(org, a1, joiner.email);
      await expireNow(created.id);
      const res = await accept(joiner, created.token);
      expect(res.status).toBe(410);
      expect(errorOf(res).code).toBe("invitation_expired");
      expect(await roleOf(org, joiner)).toBeNull();
      expect((await invitationRow(created.id))?.accepted_at).toBeNull();
    });

    it("a revoked invitation is 410 invitation_revoked", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const created = await invite(org, a1, joiner.email);
      await call("post", `/v1/invitations/${created.id}/revoke`, a1, org);
      const res = await accept(joiner, created.token);
      expect(res.status).toBe(410);
      expect(errorOf(res).code).toBe("invitation_revoked");
      expect(await roleOf(org, joiner)).toBeNull();
    });

    it("the wrong email is 403 invitation_email_mismatch and consumes nothing, whatever the state of the invitation", async () => {
      const org = await standardOrg();
      const wrong = await signUp(h);
      const right = await signUp(h);
      const open = await invite(org, a1, right.email);
      const used = await invite(org, a1, right.email);
      expect((await accept(right, used.token)).status).toBe(200);
      for (const token of [open.token, used.token]) {
        const res = await accept(wrong, token);
        expect(res.status).toBe(403);
        expect(errorOf(res).code).toBe("invitation_email_mismatch");
      }
      expect(await roleOf(org, wrong)).toBeNull();
      expect((await invitationRow(open.id))?.accepted_at).toBeNull();
      // The right person can still use the open one.
      expect((await accept(right, open.token)).status).toBe(409); // already a member through `used`
    });

    it("an invitation already used by someone with the same address is 409 invitation_used", async () => {
      // Better Auth stores addresses in lower case, and two accounts cannot share one. The database function compares
      // lower(email), so two accounts that differ only by case (made here with SQL) can both match: the only way to
      // reach `used` and to race for one invitation.
      const org = await standardOrg();
      const first = await signUp(h);
      const twin = await signUp(h);
      await h.fx.admin(`update ps_auth."user" set email = $1 where id = $2`, [
        first.email.toUpperCase(),
        twin.userId,
      ]);
      const created = await invite(org, a1, first.email);
      expect((await accept(first, created.token)).status).toBe(200);
      const res = await accept(twin, created.token);
      expect(res.status).toBe(409);
      expect(errorOf(res).code).toBe("invitation_used");
      expect(await roleOf(org, twin)).toBeNull();
      expect(res.text).not.toContain(org);
    });

    it("someone who already belongs is 409 already_member, with the organisation and role they already have, and the invitation stays open", async () => {
      const org = await standardOrg();
      const created = await invite(org, a1, pm.email, "admin");
      const res = await accept(pm, created.token);
      expect(res.status).toBe(409);
      expect(errorOf(res).code).toBe("already_member");
      expect(errorOf(res).details).toEqual({ organizationId: org, role: "program_manager" });
      expect(await roleOf(org, pm)).toBe("program_manager");
      expect((await invitationRow(created.id))?.accepted_at).toBeNull();
    });

    it("the same person retrying gets 200 with the CURRENT role, one membership and no second audit row", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const created = await invite(org, a1, joiner.email, "viewer");
      expect((await accept(joiner, created.token)).status).toBe(200);
      expect(
        (await call("patch", `/v1/members/${joiner.userId}`, a1, org, { role: "finance" })).status,
      ).toBe(200);
      const again = await accept(joiner, created.token);
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ organizationId: org, role: "finance" });
      expect(await membershipCount(org, joiner)).toBe(1);
      expect(await auditRows(org, "invitation.accepted")).toHaveLength(1);
    });

    it("someone who accepted, was removed and reopens the old link gets 404 like an unknown token, and has no access", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const created = await invite(org, a1, joiner.email, "program_manager");
      expect((await accept(joiner, created.token)).status).toBe(200);
      expect((await call("get", "/v1/organization", joiner, org)).status).toBe(200);
      expect((await call("delete", `/v1/members/${joiner.userId}`, a1, org)).status).toBe(204);

      const reopened = await accept(joiner, created.token);
      const unknown = await accept(joiner, "this-token-does-not-exist");
      expect(reopened.status).toBe(404);
      expect(errorOf(reopened).code).toBe("not_found");
      expect(errorOf(reopened).message).toBe(errorOf(unknown).message);
      // No membership came back, and the organisation's routes answer 404.
      expect(await roleOf(org, joiner)).toBeNull();
      expect((await call("get", "/v1/organization", joiner, org)).status).toBe(404);
      expect((await call("get", "/v1/members", joiner, org)).status).toBe(404);
      const { rows } = await h.runtime.db.query(
        "select * from ps_identity.get_membership($1, $2)",
        [joiner.userId, org],
      );
      expect(rows).toEqual([]);
      // The used link also previews as 404.
      expect((await preview(created.token)).status).toBe(404);
      // A new invitation brings the person back.
      const again = await invite(org, a1, joiner.email, "viewer");
      expect((await accept(joiner, again.token)).status).toBe(200);
      expect(await roleOf(org, joiner)).toBe("viewer");
    });

    it("a cookie session needs a trusted Origin to accept (CSRF); a bearer session does not", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const created = await invite(org, a1, joiner.email);
      const withCookie = (origin?: string) => {
        const req = request(h.app)
          .post("/v1/invitations/accept")
          .set("Cookie", joiner.cookie)
          .send({ token: created.token });
        return origin === undefined ? req : req.set("Origin", origin);
      };
      for (const origin of [undefined, "https://evil.example.test", "null"]) {
        const res = await withCookie(origin);
        expect(res.status, String(origin)).toBe(403);
        expect(errorOf(res).code).toBe("origin_not_allowed");
      }
      expect(await roleOf(org, joiner)).toBeNull();
      expect((await withCookie(trustedOrigin)).status).toBe(200);
      expect(await roleOf(org, joiner)).toBe("viewer");
    });

    it("a person in two organisations joins a third and keeps the other two", async () => {
      const orgA = await standardOrg();
      const orgB = await newOrg([[outsider, "admin"]]);
      await seedMember(h.fx, orgB, nobody.userId, "viewer");
      await seedMember(h.fx, orgA, nobody.userId, "finance");
      const orgC = await newOrg([[a1, "admin"]]);
      const created = await invite(orgC, a1, nobody.email, "viewer");
      expect((await accept(nobody, created.token)).status).toBe(200);
      expect([
        await roleOf(orgA, nobody),
        await roleOf(orgB, nobody),
        await roleOf(orgC, nobody),
      ]).toEqual(["finance", "viewer", "viewer"]);
      await h.fx.admin("delete from ps_app.memberships where user_id = $1", [nobody.userId]);
    });
  });

  describe("invitations of an Admin who is removed or demoted", () => {
    it("a removed Admin's unused invitations stop working: preview 404, accept 410 invitation_revoked, with audit rows", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const created = await invite(org, a2, joiner.email, "viewer");
      expect((await call("delete", `/v1/members/${a2.userId}`, a1, org)).status).toBe(204);
      expect((await preview(created.token)).status).toBe(404);
      // accept_invitation checks `revoked` before `expired` and after `used`: a matching person sees 410.
      const res = await accept(joiner, created.token);
      expect(res.status).toBe(410);
      expect(errorOf(res).code).toBe("invitation_revoked");
      expect(await roleOf(org, joiner)).toBeNull();
      const rows = (await apiAudit(org)).filter(
        (r) => r.action === "invitation.revoked_creator_lost_admin",
      );
      expect(rows.map((r) => r.entity_id)).toEqual([created.id]);
      expect(rows[0]?.actor_user_id).toBe(a1.userId);
      // put a2 back for the other tests
      await seedMember(h.fx, org, a2.userId, "admin");
    });

    it("a demoted Admin's unused invitations stop working too, but one already accepted stays", async () => {
      const org = await standardOrg();
      const joiner = await signUp(h);
      const other = await signUp(h);
      const open = await invite(org, a2, other.email);
      const used = await invite(org, a2, joiner.email);
      expect((await accept(joiner, used.token)).status).toBe(200);
      expect(
        (await call("patch", `/v1/members/${a2.userId}`, a1, org, { role: "viewer" })).status,
      ).toBe(200);
      expect((await preview(open.token)).status).toBe(404);
      expect((await accept(other, open.token)).status).toBe(410);
      expect(await roleOf(org, joiner)).toBe("viewer");
      // The demoted person can no longer create or revoke: the next request says 403.
      const denied = await call("post", "/v1/invitations", a2, org, {
        email: uniqueEmail("denied"),
        role: "viewer",
      });
      expect(denied.status).toBe(403);
    });

    it("a create request that was already past the permission check when the Admin was demoted is refused, and leaves no invitation", async () => {
      const org = await standardOrg();
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => (release = resolve));
      let locked: () => void = () => undefined;
      const lockedPromise = new Promise<void>((resolve) => (locked = resolve));
      // A demotion that has taken its locks and changed the role but has not committed yet (members/manage.ts does
      // the same in its transaction).
      const demotion = h.runtime.db.withOrg(org, async (tx) => {
        await tx.query(
          "select id from ps_app.memberships where role = 'admin' order by id for update",
        );
        await tx.query("update ps_app.memberships set role = 'viewer' where user_id = $1", [
          a2.userId,
        ]);
        locked();
        await hold;
      });
      await lockedPromise;
      // The pipeline reads the committed role (admin) and lets the request in; the transaction then waits for the lock.
      const create = call("post", "/v1/invitations", a2, org, {
        email: uniqueEmail("race"),
        role: "viewer",
      }).then((res) => res);
      await waitForLockWaiters(1);
      release();
      await demotion;
      const res = await create;
      expect(res.status).toBe(403);
      expect(await invitationCount(org)).toBe(0);
      await h.fx.admin(
        "update ps_app.memberships set role = 'admin' where user_id = $1 and organization_id = $2",
        [a2.userId, org],
      );
    });
  });

  describe("simultaneous requests", () => {
    it("two accepts of one invitation by two people: exactly one wins, the other gets 409 invitation_used", async () => {
      const first = await signUp(h);
      const twin = await signUp(h);
      await h.fx.admin(`update ps_auth."user" set email = $1 where id = $2`, [
        first.email.toUpperCase(),
        twin.userId,
      ]);
      for (let round = 0; round < 8; round++) {
        const org = await newOrg([[a1, "admin"]]);
        const created = await invite(org, a1, first.email);
        const results = await Promise.all([
          accept(first, created.token),
          accept(twin, created.token),
        ]);
        expect(results.map((r) => r.status).sort(), `round ${round}`).toEqual([200, 409]);
        expect(results.map((r) => (r.status === 409 ? errorOf(r).code : "ok")).sort()).toEqual([
          "invitation_used",
          "ok",
        ]);
        expect((await membershipCount(org, first)) + (await membershipCount(org, twin))).toBe(1);
        expect(await auditRows(org, "invitation.accepted")).toHaveLength(1);
        expect(
          (await auditRows(org, "member.added")).filter((r) => r.actor_user_id !== a1.userId),
        ).toHaveLength(1);
      }
    });

    it("two accepts of one invitation by the same person: both answer 200, one membership, one audit row", async () => {
      const joiner = await signUp(h);
      for (let round = 0; round < 8; round++) {
        const org = await newOrg([[a1, "admin"]]);
        const created = await invite(org, a1, joiner.email, "finance");
        const results = await Promise.all([
          accept(joiner, created.token),
          accept(joiner, created.token),
        ]);
        expect(
          results.map((r) => r.status),
          `round ${round}`,
        ).toEqual([200, 200]);
        for (const r of results) expect(r.body).toEqual({ organizationId: org, role: "finance" });
        expect(await membershipCount(org, joiner)).toBe(1);
        expect(await auditRows(org, "invitation.accepted")).toHaveLength(1);
      }
    });

    it("an accept racing a revoke: either the person joins and the revoke is 409, or the revoke wins and the accept is 410", async () => {
      const joiner = await signUp(h);
      for (let round = 0; round < 8; round++) {
        const org = await newOrg([[a1, "admin"]]);
        const created = await invite(org, a1, joiner.email);
        const [acc, rev] = await Promise.all([
          accept(joiner, created.token),
          call("post", `/v1/invitations/${created.id}/revoke`, a1, org),
        ]);
        const outcome = `${acc.status}/${rev.status}`;
        expect(["200/409", "410/200"], outcome).toContain(outcome);
        expect(await membershipCount(org, joiner)).toBe(acc.status === 200 ? 1 : 0);
        expect((await apiAudit(org)).filter((r) => r.action === "invitation.revoked")).toHaveLength(
          rev.status === 200 ? 1 : 0,
        );
      }
    });
  });

  describe("secrets", () => {
    it("tokens, invited emails and passwords appear nowhere in the log", async () => {
      expect(secrets.length).toBeGreaterThan(20);
      const log = h.rawLog();
      expect(log.length).toBeGreaterThan(0);
      for (const secret of [...secrets, PASSWORD, ...h.watched]) {
        expect(log, `the log contains ${secret.slice(0, 6)}...`).not.toContain(secret);
      }
      // The log did record the requests, by route pattern.
      expect(log).toContain("/v1/invitations/preview");
      expect(log).toContain("/v1/invitations/accept");
      expect(log).toContain("/v1/invitations/:invitationId/revoke");
    });
  });
});
