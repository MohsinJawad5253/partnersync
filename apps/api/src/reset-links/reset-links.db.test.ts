// P1-09 over real HTTP: Admin reset links, with the real Better Auth, the real membership lookup and a throwaway migrated
// database (migrations 0001 to 0007), directly and through the PgBouncer twin. Run with `pnpm test:db`; it fails (never
// skips) when Postgres or the pooler is down.
// Everything is synthetic: example.test addresses, throwaway passwords, made-up organisation names.
import { createHash } from "node:crypto";
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seedMember } from "../../../../packages/db/src/test-support/identity.js";
import { mountAuth } from "../auth/mount.js";
import { changeMemberRole, removeMember } from "../members/manage.js";
import { silentLogger } from "../logger.js";
import { makeTestApp } from "../test-support/app.js";
import {
  OTHER_PASSWORD,
  PASSWORD,
  createHarness,
  signIn,
  signUp,
  trustedOrigin,
  whoAmI,
  type Harness,
  type SignedUp,
} from "../test-support/auth-harness.js";

type Role = "admin" | "program_manager" | "finance" | "viewer";
type Method = "get" | "post" | "patch" | "delete";

interface ErrorBody {
  error: { code: string; message: string; requestId: string; details?: Record<string, string> };
}
interface Created {
  id: string;
  token: string;
  expiresAt: string;
}
interface AuditRow {
  action: string;
  entity_type: string;
  entity_id: string;
  actor_user_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}
interface LinkRow {
  id: string;
  organization_id: string;
  membership_id: string;
  created_by_user_id: string;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  cancelled_at: Date | null;
  token_hash: Buffer;
}

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");
const secretOf = (token: string) => token.split(".")[2] ?? "";
const API_AUDIT = [
  "reset_link.created",
  "reset_link.claimed",
  "reset_link.used",
  "reset_link.failed",
  "reset_link.cancelled",
];
const GENERIC = {
  status: 400,
  code: "reset_link_invalid",
  message: "This reset link is not valid",
};
const REFUSAL = {
  status: 409,
  code: "reset_not_allowed",
  message: "A reset link cannot be created for this person",
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("Admin reset links, database %s", (_label, pooled) => {
  let h: Harness;
  let a1: SignedUp;
  let a2: SignedUp;
  let pm: SignedUp;
  let fin: SignedUp;
  let vw: SignedUp;
  let outsider: SignedUp;
  let orgCounter = 0;
  /** When set, the application clock stands still at this instant (link expiry). */
  let fixedNow: Date | null = null;
  /** Everything that must never appear in the log or in an audit row: tokens, secrets, passwords, emails. */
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
  /** The part of a failure that must not depend on why it failed. The request id differs per request. */
  const shape = (res: { status: number; body: unknown }) => ({
    status: res.status,
    code: errorOf(res).code,
    message: errorOf(res).message,
  });
  const withoutRequestId = (res: { body: unknown }) => {
    const { code, message, details } = errorOf(res);
    return { code, message, details };
  };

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
  /** An organisation with two Admins and one person of every other role. */
  const standardOrg = () =>
    newOrg([
      [a1, "admin"],
      [a2, "admin"],
      [pm, "program_manager"],
      [fin, "finance"],
      [vw, "viewer"],
    ]);

  /** A new person in the organisation (signed up, a member only here). */
  const member = async (org: string, role: Role = "viewer"): Promise<SignedUp> => {
    const person = await signUp(h);
    await seedMember(h.fx, org, person.userId, role);
    secrets.push(person.email);
    return person;
  };

  const createLinkRaw = (org: string | null, admin: SignedUp | null, target: string) =>
    call("post", `/v1/members/${target}/reset-links`, admin, org);
  const createLink = async (org: string, admin: SignedUp, target: SignedUp): Promise<Created> => {
    const res = await createLinkRaw(org, admin, target.userId);
    if (res.status !== 201) throw new Error(`create failed with ${res.status}`);
    const created = res.body as Created;
    secrets.push(created.token, secretOf(created.token));
    return created;
  };
  const useLink = (token: string, newPassword: string = OTHER_PASSWORD) =>
    request(h.app).post("/v1/reset-links/use").send({ token, newPassword });

  const linkRow = async (id: string): Promise<LinkRow | undefined> => {
    const { rows } = await h.fx.admin<LinkRow>("select * from ps_app.reset_links where id = $1", [
      id,
    ]);
    return rows[0];
  };
  const linkCount = async (org: string): Promise<number> => {
    const { rows } = await h.fx.admin<{ n: number }>(
      "select count(*)::int as n from ps_app.reset_links where organization_id = $1",
      [org],
    );
    return rows[0]?.n ?? 0;
  };
  const openLinks = async (org: string, userId: string): Promise<number> => {
    const { rows } = await h.fx.admin<{ n: number }>(
      `select count(*)::int as n from ps_app.reset_links l join ps_app.memberships m on m.id = l.membership_id
        where l.organization_id = $1 and m.user_id = $2 and l.used_at is null and l.cancelled_at is null`,
      [org, userId],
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
    (await auditRows(org)).filter((r) => API_AUDIT.includes(r.action));
  const verificationCount = async (): Promise<number> => {
    const { rows } = await h.fx.admin<{ n: number }>(
      "select count(*)::int as n from ps_auth.verification",
    );
    return rows[0]?.n ?? 0;
  };
  const accept = (who: SignedUp, token: string) =>
    call("post", "/v1/invitations/accept", who, null, { token });
  /** `joiner` is invited into `org` by `admin` and accepts. Returns the accept response. */
  const join = async (org: string, admin: SignedUp, joiner: SignedUp) => {
    const inv = await call("post", "/v1/invitations", admin, org, {
      email: joiner.email,
      role: "viewer",
    });
    expect(inv.status).toBe(201);
    const token = (inv.body as { token: string }).token;
    secrets.push(token);
    return accept(joiner, token);
  };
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
      ["One", "Two", "Pat", "Fin", "View", "Out"].map((name) =>
        signUp(h, { name: `Person ${name}` }),
      ),
    );
    [a1, a2, pm, fin, vw, outsider] = people as [
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
      SignedUp,
    ];
    secrets.push(...people.map((p) => p.email), PASSWORD, OTHER_PASSWORD);
  });

  afterAll(async () => {
    await h?.dispose();
  });

  afterEach(() => {
    fixedNow = null;
    vi.restoreAllMocks();
  });

  describe("create: every role, a non-member and a signed-out caller", () => {
    it("only the Admin may create a link; the other three roles get 403 and nothing changes", async () => {
      const org = await standardOrg();
      const target = await member(org);
      for (const [role, who] of [
        ["program_manager", pm],
        ["finance", fin],
        ["viewer", vw],
      ] as const) {
        const res = await createLinkRaw(org, who, target.userId);
        expect(res.status, role).toBe(403);
        expect(errorOf(res).code).toBe("forbidden");
      }
      expect(await linkCount(org)).toBe(0);
      expect(await apiAudit(org)).toHaveLength(0);
      for (const admin of [a1, a2]) {
        expect((await createLinkRaw(org, admin, target.userId)).status).toBe(201);
      }
    });

    it("an Admin may create a link for another Admin of the organisation", async () => {
      const org = await standardOrg();
      const otherAdmin = await member(org, "admin"); // a2 is in many test organisations, so use a fresh Admin
      const res = await createLinkRaw(org, a1, otherAdmin.userId);
      expect(res.status).toBe(201);
      secrets.push((res.body as Created).token);
    });

    it("a non-member (even an Admin elsewhere) gets 404, a signed-out caller 401, a bad header 400", async () => {
      const org = await standardOrg();
      const other = await newOrg([[outsider, "admin"]]);
      const target = await member(org);
      for (const org2 of [org]) {
        const res = await createLinkRaw(org2, outsider, target.userId);
        expect(res.status).toBe(404);
        expect(errorOf(res).code).toBe("not_found");
      }
      expect((await createLinkRaw(org, null, target.userId)).status).toBe(401);
      for (const header of [null, "", "not-a-uuid", "1' or '1'='1"]) {
        const res = await createLinkRaw(header, a1, target.userId);
        expect(res.status, String(header)).toBe(400);
        expect(errorOf(res).code).toBe("invalid_organization_header");
      }
      expect(await linkCount(org)).toBe(0);
      expect(await linkCount(other)).toBe(0);
    });

    it("another organisation's member and an unknown user are the same 404 as a non-member target", async () => {
      const org = await standardOrg();
      const elsewhere = await newOrg([[outsider, "admin"]]);
      const stranger = await member(elsewhere);
      const unknown = await createLinkRaw(org, a1, "no-such-user");
      const foreign = await createLinkRaw(org, a1, stranger.userId);
      const nobody = await createLinkRaw(org, a1, outsider.userId);
      for (const res of [unknown, foreign, nobody]) {
        expect(res.status).toBe(404);
        expect(errorOf(res).code).toBe("not_found");
      }
      expect(withoutRequestId(foreign)).toEqual(withoutRequestId(unknown));
      expect(await linkCount(org)).toBe(0);
      expect(await linkCount(elsewhere)).toBe(0);
    });
  });

  describe("create: one refusal that does not say why", () => {
    it("a target in several organisations and an Admin who picks themselves get the same 409, and nothing is created", async () => {
      const org = await standardOrg();
      const second = await newOrg([[outsider, "admin"]]);
      const shared = await member(org);
      await seedMember(h.fx, second, shared.userId, "viewer");
      const tokensBefore = await verificationCount();

      const multi = await createLinkRaw(org, a1, shared.userId);
      const self = await createLinkRaw(org, a1, a1.userId);
      for (const res of [multi, self]) expect(shape(res)).toEqual(REFUSAL);
      expect(withoutRequestId(multi)).toEqual(withoutRequestId(self));
      expect(JSON.stringify(multi.body)).not.toContain(second);
      expect(multi.text).not.toMatch(/organi[sz]ation/i);

      expect(await linkCount(org)).toBe(0);
      expect(await apiAudit(org)).toHaveLength(0);
      // Better Auth was not even asked for a token.
      expect(await verificationCount()).toBe(tokensBefore);
      expect(multi.headers["cache-control"]).toBe("no-store");
      expect(multi.headers["referrer-policy"]).toBe("no-referrer");
    });

    it("an Admin of two organisations cannot get a link either, from either organisation", async () => {
      const orgOne = await standardOrg();
      const orgTwo = await newOrg([[outsider, "admin"]]);
      const both = await member(orgOne, "admin");
      await seedMember(h.fx, orgTwo, both.userId, "admin");
      expect(shape(await createLinkRaw(orgOne, a1, both.userId))).toEqual(REFUSAL);
      expect(shape(await createLinkRaw(orgTwo, outsider, both.userId))).toEqual(REFUSAL);
    });
  });

  describe("create: what is stored, returned and audited", () => {
    it("returns the composite token once, stores only the hash of the secret, one hour of life, the creator from the session", async () => {
      const org = await standardOrg();
      const target = await member(org);
      fixedNow = new Date("2030-01-01T00:00:00.000Z");
      const res = await createLinkRaw(org, a1, target.userId);
      expect(res.status).toBe(201);
      const created = res.body as Created;
      secrets.push(created.token, secretOf(created.token));
      expect(Object.keys(created).sort()).toEqual(["expiresAt", "id", "token"]);
      expect(created.expiresAt).toBe("2030-01-01T01:00:00.000Z");
      expect(created.token).toMatch(new RegExp(`^${org}\\.${created.id}\\.[A-Za-z0-9_-]{16,128}$`));
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.text.toLowerCase()).not.toContain("example.test");

      const row = await linkRow(created.id);
      expect(row?.organization_id).toBe(org);
      expect(row?.created_by_user_id).toBe(a1.userId);
      expect(row?.expires_at.toISOString()).toBe("2030-01-01T01:00:00.000Z");
      expect(row?.used_at).toBeNull();
      expect(row?.cancelled_at).toBeNull();
      expect(row?.token_hash).toHaveLength(32);
      expect(row?.token_hash.toString("hex")).toBe(sha256Hex(secretOf(created.token)));
      // Neither the secret nor the whole token is anywhere in the stored row.
      expect(JSON.stringify(row)).not.toContain(secretOf(created.token));
      expect(JSON.stringify(row)).not.toContain(created.token);
    });

    it("the link expires when Better Auth's own token does (one hour, its default)", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const row = await linkRow(created.id);
      const { rows } = await h.fx.admin<{ expiresAt: Date }>(
        `select "expiresAt" from ps_auth.verification where value = $1 order by "createdAt" desc limit 1`,
        [target.userId],
      );
      const diff = Math.abs((rows[0]?.expiresAt.getTime() ?? 0) - (row?.expires_at.getTime() ?? 1));
      expect(diff).toBeLessThan(5_000);
      expect(diff).toBeGreaterThanOrEqual(0);
    });

    it("writes one audit row in the same transaction: identifiers and the expiry, never the token, a hash or an email", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const membership = await h.fx.admin<{ id: string }>(
        "select id from ps_app.memberships where organization_id = $1 and user_id = $2",
        [org, target.userId],
      );
      const rows = await apiAudit(org);
      expect(rows).toEqual([
        {
          action: "reset_link.created",
          entity_type: "reset_link",
          entity_id: created.id,
          actor_user_id: a1.userId,
          before: null,
          after: {
            reset_link_id: created.id,
            membership_id: membership.rows[0]?.id,
            expires_at: created.expiresAt,
          },
        },
      ]);
      const text = JSON.stringify(rows);
      expect(text).not.toContain(created.token);
      expect(text).not.toContain(secretOf(created.token));
      expect(text).not.toContain(sha256Hex(secretOf(created.token)));
      expect(text).not.toContain("example.test");
    });

    it("an audit failure fails the change: no link row, no response token (500), and the person can be retried", async () => {
      const org = await standardOrg();
      const target = await member(org);
      await h.fx.admin(`
        create function ps_app.test_fail_audit() returns trigger language plpgsql as $$
        begin if new.action = 'reset_link.created' then raise exception 'audit is down'; end if; return new; end $$;
        create trigger test_fail_audit before insert on ps_app.audit_log
          for each row execute function ps_app.test_fail_audit();`);
      try {
        const res = await createLinkRaw(org, a1, target.userId);
        expect(res.status).toBe(500);
        expect(errorOf(res).code).toBe("internal");
        expect(await linkCount(org)).toBe(0);
        expect(res.text).not.toMatch(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\./,
        ); // no token
      } finally {
        await h.fx.admin(
          "drop trigger test_fail_audit on ps_app.audit_log; drop function ps_app.test_fail_audit()",
        );
      }
      expect((await createLinkRaw(org, a1, target.userId)).status).toBe(201);
    });

    it("a newer link replaces the old one: the old one is cancelled and audited as `replaced`, and no longer works", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const first = await createLink(org, a1, target);
      const second = await createLink(org, a2, target);
      expect((await linkRow(first.id))?.cancelled_at).not.toBeNull();
      expect((await linkRow(second.id))?.cancelled_at).toBeNull();
      expect(await openLinks(org, target.userId)).toBe(1);
      const cancelled = (await apiAudit(org)).filter((r) => r.action === "reset_link.cancelled");
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({
        entity_id: first.id,
        actor_user_id: a2.userId, // the Admin who replaced it
        before: null,
        after: { reset_link_id: first.id, reason: "replaced" },
      });
      expect(shape(await useLink(first.token))).toEqual(GENERIC);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      expect((await useLink(second.token)).status).toBe(204);
    });

    it("two simultaneous creates for one person leave exactly one open link", async () => {
      const org = await standardOrg();
      const target = await member(org);
      for (let round = 0; round < 6; round++) {
        const results = await Promise.all([
          createLinkRaw(org, a1, target.userId),
          createLinkRaw(org, a2, target.userId),
        ]);
        expect(results.map((r) => r.status)).toEqual([201, 201]);
        for (const r of results) secrets.push((r.body as Created).token);
        expect(await openLinks(org, target.userId), `round ${round}`).toBe(1);
      }
    });

    it("a request already past the permission check when the Admin was demoted is refused, and leaves no link", async () => {
      const org = await standardOrg();
      const target = await member(org);
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => (release = resolve));
      let locked: () => void = () => undefined;
      const lockedPromise = new Promise<void>((resolve) => (locked = resolve));
      // A demotion that has taken its locks and changed the role but has not committed yet (members/manage.ts).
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
      const create = createLinkRaw(org, a2, target.userId).then((res) => res);
      await waitForLockWaiters(1);
      release();
      await demotion;
      const res = await create;
      expect(res.status).toBe(403);
      expect(await linkCount(org)).toBe(0);
    });
  });

  describe("use: the whole flow", () => {
    it("a member gets a link, uses it, signs in with the new password only, and every earlier session is dead", async () => {
      const org = await standardOrg();
      const target = await member(org, "finance");
      const second = await signIn(h, target.email, PASSWORD);
      const bystander = await member(org);
      const created = await createLink(org, a1, target);

      const res = await useLink(created.token, OTHER_PASSWORD);
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");

      expect((await signIn(h, target.email, OTHER_PASSWORD)).status).toBe(200);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(401);
      expect((await whoAmI(h, { bearer: target.bearer })).userId).toBeNull();
      expect((await whoAmI(h, { cookie: second.cookie })).userId).toBeNull();
      expect((await whoAmI(h, { bearer: bystander.bearer })).userId).toBe(bystander.userId);
      // The membership and role are untouched.
      const asNew = await signIn(h, target.email, OTHER_PASSWORD);
      const me = await call("get", "/v1/organization", { ...target, bearer: asNew.bearer }, org);
      expect((me.body as { role: string }).role).toBe("finance");

      const row = await linkRow(created.id);
      expect(row?.used_at).not.toBeNull();
      expect(row?.cancelled_at).toBeNull();
    });

    it("writes `reset_link.used` with the person as actor (read from the row, not the request) and nothing secret", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      expect((await useLink(created.token)).status).toBe(204);
      const used = await auditRows(org, "reset_link.used");
      expect(used).toHaveLength(1);
      const row = await linkRow(created.id);
      expect(used[0]).toEqual({
        action: "reset_link.used",
        entity_type: "reset_link",
        entity_id: created.id,
        actor_user_id: target.userId,
        before: null,
        after: {
          reset_link_id: created.id,
          membership_id: row?.membership_id,
          // The database keeps microseconds; the row read through node-postgres has milliseconds.
          used_at: expect.stringContaining(row?.used_at?.toISOString().slice(0, -1) ?? "missing"),
        },
      });
      // Changed with the claim-first restructure: the claim has its own audit row now, written before Better Auth.
      expect((await apiAudit(org)).map((r) => r.action)).toEqual([
        "reset_link.created",
        "reset_link.claimed",
        "reset_link.used",
      ]);
      const claimed = (await auditRows(org, "reset_link.claimed"))[0];
      expect(claimed).toMatchObject({
        entity_id: created.id,
        actor_user_id: target.userId,
        before: null,
        after: {
          reset_link_id: created.id,
          membership_id: row?.membership_id,
          expires_at: created.expiresAt,
        },
      });
      const text = JSON.stringify(await auditRows(org));
      for (const secret of [created.token, secretOf(created.token), OTHER_PASSWORD, target.email]) {
        expect(text).not.toContain(secret);
      }
      expect(text).not.toContain(sha256Hex(secretOf(created.token)));
    });

    it("a link works once: the second use is the generic failure and the password stays as the first use set it", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      expect((await useLink(created.token, OTHER_PASSWORD)).status).toBe(204);
      const again = await useLink(created.token, "a-third-password-3");
      expect(shape(again)).toEqual(GENERIC);
      expect((await signIn(h, target.email, OTHER_PASSWORD)).status).toBe(200);
      expect((await signIn(h, target.email, "a-third-password-3")).status).toBe(401);
      expect(await auditRows(org, "reset_link.used")).toHaveLength(1);
    });

    it("two simultaneous uses: exactly one wins, many rounds, one audit row each", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const reset = vi.spyOn(h.runtime.auth.api, "resetPassword"); // calls through; counts
      for (let round = 0; round < 8; round++) {
        const created = await createLink(org, a1, target);
        reset.mockClear();
        const results = await Promise.all([
          useLink(created.token, `${OTHER_PASSWORD}-${round}a`),
          useLink(created.token, `${OTHER_PASSWORD}-${round}b`),
          useLink(created.token, `${OTHER_PASSWORD}-${round}c`),
        ]);
        expect(results.map((r) => r.status).sort(), `round ${round}`).toEqual([204, 400, 400]);
        for (const r of results.filter((x) => x.status === 400)) {
          expect(shape(r)).toEqual(GENERIC);
        }
        // Exactly one claim, Better Auth called exactly once, one used row, no failed row.
        expect(reset).toHaveBeenCalledTimes(1);
        for (const [action, n] of [
          ["reset_link.claimed", 1],
          ["reset_link.used", 1],
          ["reset_link.failed", 0],
        ] as const) {
          expect(
            (await auditRows(org, action)).filter((r) => r.entity_id === created.id),
            `${action} round ${round}`,
          ).toHaveLength(n);
        }
        // Exactly one of the three passwords is the current one.
        const winners = (
          await Promise.all(
            ["a", "b", "c"].map((s) => signIn(h, target.email, `${OTHER_PASSWORD}-${round}${s}`)),
          )
        ).filter((r) => r.status === 200);
        expect(winners).toHaveLength(1);
      }
    });

    it("the known limit: the Admin who creates a link can use it themselves, and the audit log shows who did what", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      // a1 holds the link and picks the password: it works. This is documented in apps/api/README.md.
      expect((await useLink(created.token, "chosen-by-the-admin-1")).status).toBe(204);
      expect((await signIn(h, target.email, "chosen-by-the-admin-1")).status).toBe(200);
      const rows = await apiAudit(org);
      expect(rows.map((r) => [r.action, r.actor_user_id])).toEqual([
        ["reset_link.created", a1.userId], // the creator
        ["reset_link.claimed", target.userId], // the member whose password is about to change
        ["reset_link.used", target.userId], // the member whose password changed
      ]);
      expect(rows[2]?.after).toMatchObject({ reset_link_id: created.id });
      secrets.push("chosen-by-the-admin-1");
    });
  });

  describe("use: every failure is the same answer", () => {
    it("expired by the clock: refused at and after the expiry, accepted one second before", async () => {
      const org = await standardOrg();
      const target = await member(org);
      fixedNow = new Date("2030-01-01T00:00:00.000Z");
      const created = await createLink(org, a1, target);
      fixedNow = new Date("2030-01-01T01:00:00.000Z"); // exactly the expiry
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
      fixedNow = new Date("2030-01-01T05:00:00.000Z");
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
      expect((await linkRow(created.id))?.used_at).toBeNull();
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      fixedNow = new Date("2030-01-01T00:59:59.000Z");
      expect((await useLink(created.token)).status).toBe(204);
    });

    it("a link cancelled by an Admin replacing it, a link of a removed person, and an unknown link all look alike", async () => {
      const org = await standardOrg();
      const gone = await member(org);
      const goneLink = await createLink(org, a1, gone);
      const keep = await member(org);
      const replaced = await createLink(org, a1, keep);
      await createLink(org, a1, keep);
      // The Admin removes the person: the link rows follow the membership (ON DELETE CASCADE).
      expect((await call("delete", `/v1/members/${gone.userId}`, a1, org)).status).toBe(204);
      expect(await linkRow(goneLink.id)).toBeUndefined();
      const removal = (await auditRows(org, "member.removed")).find(
        (r) => (r.before as { user_id?: string } | null)?.user_id === gone.userId,
      );
      expect(removal?.after).toMatchObject({ reset_links_cancelled: 1 });

      const unknown = `${org}.${"f".repeat(8)}-ffff-4fff-8fff-${"f".repeat(12)}.${secretOf(goneLink.token)}`;
      const responses = [
        await useLink(goneLink.token),
        await useLink(replaced.token),
        await useLink(unknown),
        await useLink("garbage"),
      ];
      for (const res of responses) expect(shape(res)).toEqual(GENERIC);
      for (const res of responses) {
        expect(withoutRequestId(res)).toEqual(withoutRequestId(responses[0] as never));
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
      }
      expect((await signIn(h, gone.email, PASSWORD)).status).toBe(200); // password unchanged
      expect(await auditRows(org, "reset_link.used")).toHaveLength(0);
    });

    it("tampered and malformed tokens are the generic failure and change nothing", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const [o, l, s] = created.token.split(".") as [string, string, string];
      const flipped = `${s.slice(0, -1)}${s.endsWith("A") ? "B" : "A"}`;
      const bad = [
        `${o}.${l}.${flipped}`,
        `${o}.${l}.${s.slice(0, -1)}`,
        `${o}.${l}.${s}x`,
        `${o}.${l}.${s}.`,
        `${o}.${l}`,
        `${o}.${l}.`,
        `${o}..${s}`,
        `.${l}.${s}`,
        `${o.toUpperCase()}.${l}.${s}`,
        ` ${created.token}`,
        `${created.token}\n`,
        `${created.token}%00`,
        `${s}`,
        `${l}.${o}.${s}`,
        `${o}.${o}.${s}`,
        "x".repeat(300),
        `${o}.${l}.${"a".repeat(129)}`,
      ];
      const failures = [];
      for (const token of bad) {
        const res = await useLink(token);
        // A token longer than the schema allows is a 400 validation_failed (nothing to do with any link); the rest
        // are all the same generic failure.
        if (token.length > 256) {
          expect(errorOf(res).code).toBe("validation_failed");
        } else {
          failures.push(res);
          expect(shape(res), JSON.stringify(token)).toEqual(GENERIC);
        }
      }
      for (const res of failures)
        expect(withoutRequestId(res)).toEqual(withoutRequestId(failures[0] as never));
      expect((await linkRow(created.id))?.used_at).toBeNull();
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      // The untouched link still works.
      expect((await useLink(created.token)).status).toBe(204);
    });

    it("a secret is bound to its own link, organisation and person", async () => {
      const org = await standardOrg();
      const other = await newOrg([[outsider, "admin"]]);
      const x = await member(org);
      const y = await member(org);
      const lx = await createLink(org, a1, x);
      const ly = await createLink(org, a1, y);
      const [o, , sx] = lx.token.split(".") as [string, string, string];
      const sy = secretOf(ly.token);
      const attempts = [
        `${o}.${lx.id}.${sy}`, // another person's secret on my link
        `${o}.${ly.id}.${sx}`, // my secret on another person's link
        `${other}.${lx.id}.${sx}`, // the right link and secret, under another organisation (row-level security)
        `${other}.${ly.id}.${sy}`,
      ];
      for (const token of attempts) expect(shape(await useLink(token)), token).toEqual(GENERIC);

      // The same person's OTHER link: x's first link is replaced, but Better Auth still holds its token. Its secret on
      // the new link's id must fail on our hash, and must not reset the password.
      const lx2 = await createLink(org, a1, x);
      expect(shape(await useLink(`${o}.${lx2.id}.${sx}`))).toEqual(GENERIC);
      expect(shape(await useLink(lx.token))).toEqual(GENERIC); // and the replaced link itself is dead

      for (const person of [x, y]) {
        expect((await signIn(h, person.email, PASSWORD)).status).toBe(200);
      }
      for (const id of [lx.id, ly.id, lx2.id]) {
        expect((await linkRow(id))?.used_at).toBeNull();
      }
      // Nothing was consumed: the right tokens still work.
      expect((await useLink(lx2.token)).status).toBe(204);
      expect((await useLink(ly.token)).status).toBe(204);
    });

    it("a weak password is a 400 validation_failed before the link is touched; the link still works afterwards", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      for (const weak of ["short", "x".repeat(11), "y".repeat(129)]) {
        const res = await useLink(created.token, weak);
        expect(res.status).toBe(400);
        expect(errorOf(res).code).toBe("validation_failed");
        expect(res.text).not.toContain(weak);
        expect(res.headers["cache-control"]).toBe("no-store");
      }
      expect((await linkRow(created.id))?.used_at).toBeNull();
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      expect(await auditRows(org, "reset_link.used")).toHaveLength(0);
      // Exactly 12 and exactly 128 characters are allowed.
      expect((await useLink(created.token, "z".repeat(12))).status).toBe(204);
      const again = await createLink(org, a1, target);
      expect((await useLink(again.token, "z".repeat(128))).status).toBe(204);
      // A weak password with an invalid link says nothing about the password: the generic failure.
      expect(shape(await useLink("garbage", "short"))).toEqual(GENERIC);
      expect(shape(await useLink(created.token, "short"))).toEqual(GENERIC); // already used
    });

    it("the person is in several organisations when the link is used (nothing cancelled it): refused, password unchanged", async () => {
      const org = await standardOrg();
      const second = await newOrg([[outsider, "admin"]]);
      const target = await member(org);
      const created = await createLink(org, a1, target);
      // Joined another organisation without going through accept (so no cleanup ran): the recheck is the guarantee.
      await seedMember(h.fx, second, target.userId, "viewer");
      expect((await linkRow(created.id))?.cancelled_at).toBeNull();
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      expect((await linkRow(created.id))?.used_at).toBeNull();
      expect(await auditRows(org, "reset_link.used")).toHaveLength(0);
    });

    /** Makes every audit insert of this action fail (a trigger of the throwaway database) while `fn` runs. */
    const withFailingAudit = async <T>(action: string, fn: () => Promise<T>): Promise<T> => {
      await h.fx.admin(`
        create function ps_app.test_fail_audit() returns trigger language plpgsql as $$
        begin if new.action = '${action}' then raise exception 'audit is down'; end if; return new; end $$;
        create trigger test_fail_audit before insert on ps_app.audit_log
          for each row execute function ps_app.test_fail_audit();`);
      try {
        return await fn();
      } finally {
        await h.fx.admin(
          "drop trigger test_fail_audit on ps_app.audit_log; drop function ps_app.test_fail_audit()",
        );
      }
    };
    const actionsFor = async (org: string, linkId: string): Promise<string[]> =>
      (await apiAudit(org)).filter((r) => r.entity_id === linkId).map((r) => r.action);

    // Changed with the claim-first restructure: this test used to say that a Better Auth failure rolled the claim back.
    it("a failure of Better Auth after the claim leaves the link SPENT: claimed and failed rows, password unchanged, a new link is needed", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      // Better Auth's own token is gone (as if it had expired there), the link row is still fine.
      await h.fx.admin("delete from ps_auth.verification where value = $1", [target.userId]);
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
      expect((await linkRow(created.id))?.used_at).not.toBeNull(); // spent, never un-claimed
      expect(await actionsFor(org, created.id)).toEqual([
        "reset_link.created",
        "reset_link.claimed",
        "reset_link.failed",
      ]);
      const failed = (await auditRows(org, "reset_link.failed"))[0];
      expect(failed?.after).toEqual({
        reset_link_id: created.id,
        membership_id: (await linkRow(created.id))?.membership_id,
        reason: "auth_error",
      });
      expect(failed?.actor_user_id).toBe(target.userId);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      expect((await signIn(h, target.email, OTHER_PASSWORD)).status).toBe(401);
      expect(h.logs.some((l) => l["event"] === "reset_link.auth_rejected")).toBe(true);
      // The link never works again, not even for a person who has the right secret, and Better Auth is not asked again.
      const reset = vi.spyOn(h.runtime.auth.api, "resetPassword");
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
      expect(reset).not.toHaveBeenCalled();
      // The Admin creates a new link, and that one works.
      const fresh = await createLink(org, a1, target);
      expect((await useLink(fresh.token)).status).toBe(204);
    });

    it("an error thrown by the Better Auth dependency is the same: spent link, generic failure, one claimed and one failed row", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const reset = vi
        .spyOn(h.runtime.auth.api, "resetPassword")
        .mockRejectedValueOnce(new Error("forced failure"));
      const res = await useLink(created.token);
      expect(shape(res)).toEqual(GENERIC);
      expect(res.text).not.toContain("forced failure");
      expect(reset).toHaveBeenCalledTimes(1);
      expect(await actionsFor(org, created.id)).toEqual([
        "reset_link.created",
        "reset_link.claimed",
        "reset_link.failed",
      ]);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      // The mock was used once; the next call would go to the real Better Auth, which still holds a valid token. The
      // link must still be dead.
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
      expect(reset).toHaveBeenCalledTimes(1);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
    });

    it("if even the failed row cannot be written, the link is still spent and only the request id is logged", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      vi.spyOn(h.runtime.auth.api, "resetPassword").mockRejectedValueOnce(new Error("forced"));
      const res = await withFailingAudit("reset_link.failed", () => useLink(created.token));
      expect(shape(res)).toEqual(GENERIC);
      expect(await actionsFor(org, created.id)).toEqual([
        "reset_link.created",
        "reset_link.claimed",
      ]);
      const logged = h.logs.filter((l) => l["event"] === "reset_link.failed_audit_failed");
      expect(logged.length).toBeGreaterThan(0);
      expect(JSON.stringify(logged.at(-1))).not.toContain(target.userId);
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
    });

    it("lost connection after Better Auth commits: the password IS changed, the link is spent, a claimed row has no used row, the answer is the generic failure", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const res = await withFailingAudit("reset_link.used", () =>
        useLink(created.token, OTHER_PASSWORD),
      );
      expect(shape(res)).toEqual(GENERIC);
      // Better Auth really did reset the password and every session ...
      expect((await signIn(h, target.email, OTHER_PASSWORD)).status).toBe(200);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(401);
      expect((await whoAmI(h, { bearer: target.bearer })).userId).toBeNull();
      // ... the claim is committed and there is no used row: the outcome is "unknown" to anyone reading the log ...
      expect(await actionsFor(org, created.id)).toEqual([
        "reset_link.created",
        "reset_link.claimed",
      ]);
      expect((await linkRow(created.id))?.used_at).not.toBeNull();
      expect(h.logs.some((l) => l["event"] === "reset_link.used_audit_failed")).toBe(true);
      // ... and the link can never be used again.
      const reset = vi.spyOn(h.runtime.auth.api, "resetPassword");
      expect(shape(await useLink(created.token, "a-third-password-3"))).toEqual(GENERIC);
      expect(reset).not.toHaveBeenCalled();
      expect((await signIn(h, target.email, "a-third-password-3")).status).toBe(401);
    });

    // Changed with the claim-first restructure: the failing audit event is now `reset_link.claimed` (written in the
    // claim's own transaction, so the claim is rolled back and Better Auth is never called).
    it("an audit failure on the claim fails the change: Better Auth is not called, the password is unchanged and the link is not consumed", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const reset = vi.spyOn(h.runtime.auth.api, "resetPassword");
      const res = await withFailingAudit("reset_link.claimed", () => useLink(created.token));
      expect(res.status).toBe(500);
      expect(reset).not.toHaveBeenCalled();
      expect((await linkRow(created.id))?.used_at).toBeNull();
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      expect((await signIn(h, target.email, OTHER_PASSWORD)).status).toBe(401);
      expect((await useLink(created.token)).status).toBe(204);
    });

    it("a refusal before the claim (wrong secret, expired link, several organisations, weak password) writes no claimed row and spends nothing", async () => {
      const org = await standardOrg();
      const second = await newOrg([[outsider, "admin"]]);
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const [o, l, s] = created.token.split(".") as [string, string, string];
      expect(
        shape(await useLink(`${o}.${l}.${s.slice(0, -1)}${s.endsWith("A") ? "B" : "A"}`)),
      ).toEqual(GENERIC);
      expect((await useLink(created.token, "short")).status).toBe(400);
      await seedMember(h.fx, second, target.userId, "viewer");
      expect(shape(await useLink(created.token))).toEqual(GENERIC);
      expect(await actionsFor(org, created.id)).toEqual(["reset_link.created"]);
      expect((await linkRow(created.id))?.used_at).toBeNull();
    });
  });

  describe("a link never outlives its creator's Admin role (P1-09 fixes)", () => {
    const creatorRows = async (org: string, creator: SignedUp): Promise<LinkRow[]> => {
      const { rows } = await h.fx.admin<LinkRow>(
        "select * from ps_app.reset_links where organization_id = $1 and created_by_user_id = $2",
        [org, creator.userId],
      );
      return rows;
    };

    it("removing an Admin cancels every open link they created, with audit rows, and those links are refused afterwards", async () => {
      const org = await standardOrg();
      const creator = await member(org, "admin");
      const [t1, t2, t3] = [await member(org), await member(org), await member(org)] as const;
      const l1 = await createLink(org, creator, t1);
      const l2 = await createLink(org, creator, t2);
      const used = await createLink(org, creator, t3);
      expect((await useLink(used.token, OTHER_PASSWORD)).status).toBe(204); // spent before: left alone
      const t4 = await member(org);
      const byOther = await createLink(org, a1, t4); // another Admin's link stays valid

      expect((await call("delete", `/v1/members/${creator.userId}`, a1, org)).status).toBe(204);

      for (const link of [l1, l2]) {
        expect((await linkRow(link.id))?.cancelled_at).not.toBeNull();
        expect(shape(await useLink(link.token))).toEqual(GENERIC);
      }
      expect((await linkRow(used.id))?.cancelled_at).toBeNull();
      expect((await linkRow(byOther.id))?.cancelled_at).toBeNull();
      const cancelled = (await auditRows(org, "reset_link.cancelled")).filter(
        (r) => (r.after as { reason?: string } | null)?.reason === "creator_lost_admin",
      );
      expect(cancelled.map((r) => r.entity_id).sort()).toEqual([l1.id, l2.id].sort());
      for (const row of cancelled) expect(row.actor_user_id).toBe(a1.userId); // the Admin who removed them
      const removed = (await auditRows(org, "member.removed")).find(
        (r) => (r.before as { user_id?: string } | null)?.user_id === creator.userId,
      );
      expect(removed?.after).toEqual({
        invitations_revoked: 0,
        reset_links_cancelled: 0,
        reset_links_cancelled_as_creator: 2,
      });
      // The untouched Admin's link still works; the people whose links were cancelled still have their old password.
      expect((await useLink(byOther.token)).status).toBe(204);
      for (const t of [t1, t2]) expect((await signIn(h, t.email, PASSWORD)).status).toBe(200);
    });

    it("demoting an Admin does the same, and the member.role_changed row says how many", async () => {
      const org = await standardOrg();
      const creator = await member(org, "admin");
      const t1 = await member(org);
      const t2 = await member(org);
      const mine = await createLink(org, creator, t1);
      const other = await createLink(org, a1, t2);

      const res = await call("patch", `/v1/members/${creator.userId}`, a1, org, { role: "viewer" });
      expect(res.status).toBe(200);

      expect((await linkRow(mine.id))?.cancelled_at).not.toBeNull();
      expect(shape(await useLink(mine.token))).toEqual(GENERIC);
      expect((await linkRow(other.id))?.cancelled_at).toBeNull();
      const changed = (await auditRows(org, "member.role_changed")).find(
        (r) => (r.after as { user_id?: string } | null)?.user_id === creator.userId,
      );
      expect(changed?.after).toMatchObject({
        role: "viewer",
        invitations_revoked: 0,
        reset_links_cancelled_as_creator: 1,
      });
      const cancelled = (await auditRows(org, "reset_link.cancelled")).filter(
        (r) => r.entity_id === mine.id,
      );
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({
        actor_user_id: a1.userId,
        after: { reset_link_id: mine.id, reason: "creator_lost_admin" },
      });
      expect((await useLink(other.token)).status).toBe(204);
      // The demoted person can no longer create links either.
      expect((await createLinkRaw(org, creator, t1.userId)).status).toBe(403);
    });

    it("a demotion that does not take away Admin touches no link, even one a non-Admin somehow created", async () => {
      const org = await standardOrg();
      const person = await member(org, "program_manager");
      const t = await member(org);
      const membership = await h.fx.admin<{ id: string }>(
        "select id from ps_app.memberships where organization_id = $1 and user_id = $2",
        [org, t.userId],
      );
      // A link whose creator is a non-Admin (only possible by hand, e.g. after an older demotion that missed it).
      const { rows } = await h.fx.admin<{ id: string }>(
        `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, token_hash)
         values ($1, $2, $3, now() + interval '1 hour', sha256(convert_to('by-a-non-admin', 'UTF8'))) returning id`,
        [org, membership.rows[0]?.id, person.userId],
      );
      const id = rows[0]?.id ?? "";
      expect(
        (await call("patch", `/v1/members/${person.userId}`, a1, org, { role: "viewer" })).status,
      ).toBe(200);
      expect((await linkRow(id))?.cancelled_at).toBeNull();
      const changed = (await auditRows(org, "member.role_changed")).find(
        (r) => (r.after as { user_id?: string } | null)?.user_id === person.userId,
      );
      expect(changed?.after).not.toHaveProperty("reset_links_cancelled_as_creator");
      expect(await auditRows(org, "reset_link.cancelled")).toHaveLength(0);
      // Same for an Admin who stays Admin (the same role again is a no-op) and for removing a non-Admin.
      const admin2 = await member(org, "admin");
      const own = await createLink(org, admin2, await member(org)); // another person: nothing is replaced
      expect(
        (await call("patch", `/v1/members/${admin2.userId}`, a1, org, { role: "admin" })).status,
      ).toBe(200);
      expect((await linkRow(own.id))?.cancelled_at).toBeNull();
      expect((await call("delete", `/v1/members/${person.userId}`, a1, org)).status).toBe(204);
      expect(await auditRows(org, "reset_link.cancelled")).toHaveLength(0);
    });

    it("removing a member cancels the open links FOR them with one audit row each, before the rows are deleted", async () => {
      const org = await standardOrg();
      const gone = await member(org);
      const l1 = await createLink(org, a1, gone);
      const l2 = await createLink(org, a2, gone); // replaces l1: l1 is cancelled (replaced), l2 is open
      expect((await call("delete", `/v1/members/${gone.userId}`, a1, org)).status).toBe(204);
      expect(await linkRow(l2.id)).toBeUndefined(); // the cascade took the rows
      const rows = await auditRows(org, "reset_link.cancelled");
      const byReason = (reason: string) =>
        rows.filter((r) => (r.after as { reason?: string } | null)?.reason === reason);
      expect(byReason("replaced").map((r) => r.entity_id)).toEqual([l1.id]);
      expect(byReason("member_removed").map((r) => r.entity_id)).toEqual([l2.id]);
      expect(byReason("member_removed")[0]).toMatchObject({
        actor_user_id: a1.userId,
        before: null,
        after: { reset_link_id: l2.id },
      });
      const removed = (await auditRows(org, "member.removed")).find(
        (r) => (r.before as { user_id?: string } | null)?.user_id === gone.userId,
      );
      expect(removed?.after).toEqual({ invitations_revoked: 0, reset_links_cancelled: 1 });
      expect(shape(await useLink(l2.token))).toEqual(GENERIC);
      expect(shape(await useLink(l1.token))).toEqual(GENERIC);
    });

    describe.each([
      ["removed", "remove"],
      ["demoted", "demote"],
    ] as const)("the race: a link is created while its creator is being %s", (_what, how) => {
      const strip = async (tx: Tx, org: string, who: SignedUp) => {
        const ctx = { actorUserId: a1.userId, organizationId: org };
        if (how === "remove") await removeMember(tx, ctx, who.userId, new Date());
        else await changeMemberRole(tx, ctx, who.userId, "viewer", new Date());
      };
      const stripOverHttp = (org: string, who: SignedUp) =>
        how === "remove"
          ? call("delete", `/v1/members/${who.userId}`, a1, org)
          : call("patch", `/v1/members/${who.userId}`, a1, org, { role: "viewer" });

      it("deterministic: the removal or demotion holds the Admin lock while the create is in flight, and the create is refused", async () => {
        for (let round = 0; round < 4; round++) {
          const org = await newOrg([[a1, "admin"]]);
          const creator = await member(org, "admin");
          const target = await member(org);
          let release: () => void = () => undefined;
          const hold = new Promise<void>((resolve) => (release = resolve));
          let locked: () => void = () => undefined;
          const lockedPromise = new Promise<void>((resolve) => (locked = resolve));
          // The real removal or demotion code, in a transaction that stays open after it has taken the Admin locks.
          const stripping = h.runtime.db.withOrg(org, async (tx) => {
            await strip(tx, org, creator);
            locked();
            await hold;
          });
          await lockedPromise;
          // The pipeline reads the committed role (Admin) and lets the request in; its transaction waits for the lock.
          const create = createLinkRaw(org, creator, target.userId).then((res) => res);
          await waitForLockWaiters(1);
          release();
          await stripping;
          const res = await create;
          expect(res.status, `round ${round}`).toBe(how === "remove" ? 404 : 403);
          expect(await creatorRows(org, creator), `round ${round}`).toHaveLength(0);
        }
      });

      it("simultaneous: whichever goes first, no usable link from a non-Admin is left, and nothing deadlocks", async () => {
        for (let round = 0; round < 8; round++) {
          const org = await newOrg([[a1, "admin"]]);
          const creator = await member(org, "admin");
          const target = await member(org);
          const [create, strippedRes] = await Promise.all([
            createLinkRaw(org, creator, target.userId),
            stripOverHttp(org, creator),
          ]);
          expect(strippedRes.status, `round ${round} strip`).toBe(how === "remove" ? 204 : 200);
          expect([201, how === "remove" ? 404 : 403], `round ${round} create`).toContain(
            create.status,
          );
          if (create.status === 201) {
            const made = create.body as Created;
            secrets.push(made.token);
            // Created first: the removal or demotion cancelled it.
            expect((await linkRow(made.id))?.cancelled_at).not.toBeNull();
            expect(shape(await useLink(made.token))).toEqual(GENERIC);
            expect(
              (await auditRows(org, "reset_link.cancelled")).filter((r) => r.entity_id === made.id),
            ).toHaveLength(1);
          }
          const open = (await creatorRows(org, creator)).filter(
            (r) => r.used_at === null && r.cancelled_at === null,
          );
          expect(open, `round ${round}`).toHaveLength(0);
          expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
        }
      });
    });
  });

  describe("joining another organisation cancels the open links elsewhere", () => {
    it("accepting an invitation cancels the person's open links in every other organisation, with audit rows", async () => {
      const home = await standardOrg();
      const third = await newOrg([[outsider, "admin"]]);
      const joined = await newOrg([[a2, "admin"]]);
      const person = await member(home);
      const link = await createLink(home, a1, person);
      const extra = await createLink(home, a1, person); // replaces `link`, which is cancelled as `replaced`
      expect((await linkRow(link.id))?.cancelled_at).not.toBeNull();

      const accepted = await join(joined, a2, person);
      expect(accepted.status).toBe(200);

      const row = await linkRow(extra.id);
      expect(row?.cancelled_at).not.toBeNull();
      expect(row?.used_at).toBeNull();
      const cancelled = (await auditRows(home, "reset_link.cancelled")).filter(
        (r) => r.entity_id === extra.id,
      );
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({
        actor_user_id: person.userId, // the person who joined
        before: null,
        after: { reset_link_id: extra.id, reason: "joined_another_org" },
      });
      // Nothing is written in the organisation that was joined or in an unrelated one.
      expect(await apiAudit(joined)).toHaveLength(0);
      expect(await apiAudit(third)).toHaveLength(0);
      // The link is dead, and a new one is refused now that the person is in two organisations.
      expect(shape(await useLink(extra.token))).toEqual(GENERIC);
      expect(shape(await createLinkRaw(home, a1, person.userId))).toEqual(REFUSAL);
      expect((await signIn(h, person.email, PASSWORD)).status).toBe(200);
    });

    it("covers each other organisation of a person who already was in two", async () => {
      const one = await standardOrg();
      const two = await newOrg([[outsider, "admin"]]);
      const joined = await newOrg([[a2, "admin"]]);
      const person = await member(one);
      const linkOne = await createLink(one, a1, person);
      await seedMember(h.fx, two, person.userId, "viewer"); // the second membership (no cleanup, as a seeded one)
      await h.fx.admin(
        `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, token_hash)
         select organization_id, id, 'seed', now() + interval '1 hour', sha256(convert_to('seed-link-two', 'UTF8'))
           from ps_app.memberships where organization_id = $1 and user_id = $2`,
        [two, person.userId],
      );
      expect((await join(joined, a2, person)).status).toBe(200);
      expect((await linkRow(linkOne.id))?.cancelled_at).not.toBeNull();
      const { rows } = await h.fx.admin<{ n: number }>(
        "select count(*)::int as n from ps_app.reset_links where organization_id = $1 and cancelled_at is not null",
        [two],
      );
      expect(rows[0]?.n).toBe(1);
      expect(await auditRows(two, "reset_link.cancelled")).toHaveLength(1);
    });

    it("an used, an already cancelled and an expired link are left alone (no audit row for them)", async () => {
      const home = await standardOrg();
      const joined = await newOrg([[a2, "admin"]]);
      const person = await member(home);
      fixedNow = new Date("2030-01-01T00:00:00.000Z");
      const stale = await createLink(home, a1, person);
      fixedNow = new Date("2030-01-01T02:00:00.000Z"); // the first link has expired now
      const fresh = await createLink(home, a1, person); // does not cancel the expired one
      expect((await linkRow(stale.id))?.cancelled_at).toBeNull();
      const before = (await auditRows(home, "reset_link.cancelled")).length;
      expect((await join(joined, a2, person)).status).toBe(200);
      expect((await linkRow(stale.id))?.cancelled_at).toBeNull();
      expect((await linkRow(fresh.id))?.cancelled_at).not.toBeNull();
      expect((await auditRows(home, "reset_link.cancelled")).length).toBe(before + 1);
    });

    it("if the cleanup fails the accept still succeeds, the failure is logged by request id only, and the use-time recheck refuses the link", async () => {
      const home = await standardOrg();
      const joined = await newOrg([[a2, "admin"]]);
      const person = await member(home);
      const link = await createLink(home, a1, person);
      const inv = await call("post", "/v1/invitations", a2, joined, {
        email: person.email,
        role: "viewer",
      });
      const token = (inv.body as { token: string }).token;
      secrets.push(token);

      const spy = vi
        .spyOn(h.runtime.db, "withOrg")
        .mockRejectedValue(new Error("the database is down"));
      const accepted = await accept(person, token);
      spy.mockRestore();
      expect(accepted.status).toBe(200);
      expect(accepted.body).toEqual({ organizationId: joined, role: "viewer" });

      // The link was NOT cancelled (the cleanup failed) ...
      expect((await linkRow(link.id))?.cancelled_at).toBeNull();
      // ... the failure is in the log with the request id and nothing else ...
      const failed = h.logs.filter((l) => l["event"] === "reset_link.cleanup_failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]?.["requestId"]).toEqual(expect.any(String));
      expect(JSON.stringify(failed[0])).not.toContain(person.userId);
      expect(JSON.stringify(failed[0])).not.toContain(home);
      // ... and the person is in two organisations, so the link is refused anyway.
      expect(shape(await useLink(link.token))).toEqual(GENERIC);
      expect((await signIn(h, person.email, PASSWORD)).status).toBe(200);
    });
  });

  describe("the blocked GET route with a valid token", () => {
    it("answers 404 with a real secret from an API-created link, never reaches Better Auth, leaks nothing and consumes nothing", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const secret = secretOf(created.token);
      const callback = encodeURIComponent(`${trustedOrigin}/reset`);

      // An application whose Better Auth handler is a recorder: the real mount (auth/mount.ts) in front of it, the real
      // blocked route, a real secret. toNodeHandler keeps the handler it was given, so the recorder has to be there
      // from the start; the real application is exercised below as well.
      const reached: string[] = [];
      const recorded = makeTestApp({
        extraRoutes: [],
        mountBeforeBody: (a) =>
          mountAuth(a, {
            auth: {
              handler: async (req: Request) => {
                reached.push(new URL(req.url).pathname);
                return new Response("{}");
              },
            } as never,
            config: { trustedOrigins: [], proxySecret: undefined },
            logger: silentLogger,
          }),
      }).app;
      await request(recorded).get("/v1/auth/get-session"); // control: an allowed path does reach the recorder
      expect(reached).toEqual(["/v1/auth/get-session"]);
      for (const path of [
        `/v1/auth/reset-password/${secret}?callbackURL=${callback}`,
        `/v1/auth/reset-password/${secret}`,
        `/v1/auth/reset-password/${created.token}`,
      ]) {
        expect((await request(recorded).get(path)).status, path).toBe(404);
      }
      expect(reached).toEqual(["/v1/auth/get-session"]); // Better Auth never saw the blocked paths

      const paths = [
        `/v1/auth/reset-password/${secret}?callbackURL=${callback}`,
        `/v1/auth/reset-password/${secret}`,
        `/v1/auth/reset-password/${created.token}`,
        `/V1/AUTH/reset-password/${secret}?callbackURL=${callback}`,
      ];
      for (const path of paths) {
        const res = await request(h.app).get(path);
        expect(res.status, path).toBe(404);
        expect(errorOf(res).code).toBe("not_found");
        expect(res.headers["location"]).toBeUndefined();
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
        expect(res.text).not.toContain(secret);
        expect(JSON.stringify(res.headers)).not.toContain(secret);
      }
      // Positive control for the block itself: without it, Better Auth would redirect and echo the token.
      const bare = await h.runtime.auth.handler(
        new Request(`${h.config.baseUrl}/v1/auth/reset-password/${secret}?callbackURL=${callback}`),
      );
      expect(bare.status).toBe(302);
      expect(bare.headers.get("location")).toContain(secret);

      // The secret is in no log line, and the link was not consumed by any of this.
      expect(h.rawLog()).not.toContain(secret);
      expect((await linkRow(created.id))?.used_at).toBeNull();
      expect((await useLink(created.token)).status).toBe(204);
    });

    it("the public Better Auth reset endpoints still answer 404 and the API route is the only way to reset", async () => {
      const org = await standardOrg();
      const target = await member(org);
      const created = await createLink(org, a1, target);
      const direct = await request(h.app)
        .post("/v1/auth/reset-password")
        .send({ token: secretOf(created.token), newPassword: OTHER_PASSWORD });
      const askAgain = await request(h.app)
        .post("/v1/auth/request-password-reset")
        .send({ email: target.email });
      expect(direct.status).toBe(404);
      expect(askAgain.status).toBe(404);
      expect((await signIn(h, target.email, PASSWORD)).status).toBe(200);
      expect((await useLink(created.token)).status).toBe(204);
    });
  });

  describe("the secrets stay secret", () => {
    it("tokens, secrets, passwords and emails appear nowhere in the log", () => {
      expect(secrets.length).toBeGreaterThan(40);
      const log = h.rawLog();
      expect(log.length).toBeGreaterThan(0);
      for (const secret of [...secrets, ...h.watched]) {
        if (secret === "") continue;
        expect(log, `the log contains ${secret.slice(0, 6)}...`).not.toContain(secret);
      }
      // The log did record the requests, by route pattern, never the path or the body.
      expect(log).toContain("/v1/members/:userId/reset-links");
      expect(log).toContain("/v1/reset-links/use");
    });

    it("no audit row of any organisation holds a token, a secret, a hash, a password or an email", async () => {
      const { rows } = await h.fx.admin<{ text: string }>(
        "select row_to_json(a)::text as text from ps_app.audit_log a",
      );
      const all = rows.map((r) => r.text).join("\n");
      for (const secret of secrets) {
        if (secret === "" || secret.length < 8) continue;
        expect(all, `an audit row contains ${secret.slice(0, 6)}...`).not.toContain(secret);
      }
      expect(all).not.toMatch(/example\.test/);
    });
  });
});

describe("rate limits on the reset-link routes, with the real application behind them", () => {
  let h: Harness;
  let admin: SignedUp;
  let target: SignedUp;
  let org: string;

  beforeAll(async () => {
    h = await createHarness({
      routeLimits: {
        resetLinkCreate: { limit: 2, windowMs: 60_000 },
        resetLinkUse: { limit: 3, windowMs: 60_000 },
      },
    });
    admin = await signUp(h);
    target = await signUp(h);
    const made = await h.fx.admin<{ id: string }>(
      "select ps_identity.create_organization($1, 'Limited Org') as id",
      [admin.userId],
    );
    org = made.rows[0]?.id ?? "";
    await seedMember(h.fx, org, target.userId, "viewer");
  });
  afterAll(async () => {
    await h?.dispose();
  });

  it("create: the third request from one address is 429, in the contract shape with Retry-After, even for a signed-out caller", async () => {
    const send = (bearer: string | null, xff?: string) => {
      const req = request(h.app)
        .post(`/v1/members/${target.userId}/reset-links`)
        .set(ORGANIZATION_HEADER, org);
      if (bearer !== null) req.set("Authorization", `Bearer ${bearer}`);
      if (xff !== undefined) req.set("X-Forwarded-For", xff);
      return req;
    };
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 4; i++) {
      last = await send(i === 1 ? null : admin.bearer, `198.51.100.${i + 1}`);
      statuses.push(last.status);
    }
    expect(statuses).toEqual([201, 401, 429, 429]);
    expect(last?.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
    expect(last?.headers["cache-control"]).toBe("no-store");
    expect((last?.body as ErrorBody).error.code).toBe("rate_limited");
  });

  it("use: the fourth request from one address is 429, and a forged X-Forwarded-For gives no fresh allowance", async () => {
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 5; i++) {
      last = await request(h.app)
        .post("/v1/reset-links/use")
        .set("X-Forwarded-For", `203.0.113.${i + 1}`)
        .send({ token: "garbage", newPassword: PASSWORD });
      statuses.push(last.status);
    }
    expect(statuses).toEqual([400, 400, 400, 429, 429]);
    expect(last?.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
    expect((last?.body as ErrorBody).error.code).toBe("rate_limited");
  });
});
