// The six ps_identity functions of ADR 0024, called as the roles that may call them (P1-03). The definer's policies
// see across organisations, so the main safety test is calling every function with another organisation's ids.
// Needs Docker services. Everything is synthetic.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, oneShot, type Fixture } from "./test-support/fixture.js";
import {
  seedInvitation,
  seedMember,
  seedOrg,
  seedUser,
  seedWorld,
  sha256,
  type SeededInvitation,
  type World,
} from "./test-support/identity.js";

let fx: Fixture;
let w: World;
let appUrl: string;
let pool: pg.Pool;

beforeAll(async () => {
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  w = await seedWorld(fx);
  appUrl = fx.urlFor(fx.roles.app);
  pool = new pg.Pool({ connectionString: appUrl, max: 12 });
});

afterAll(async () => {
  await pool?.end();
  await fx?.dispose();
});

type Row = Record<string, unknown>;
interface Called {
  rows: Row[];
  columns: string[];
}

/** Calls a function as the app role, on one pooled connection per call. */
async function call(sql: string, values: unknown[]): Promise<Called> {
  const result = await pool.query(sql, values);
  return { rows: result.rows as Row[], columns: result.fields.map((f) => f.name) };
}

const listMine = (user: string | null) =>
  call("select * from ps_identity.list_my_memberships($1)", [user]);
const getMembership = (user: string, org: string) =>
  call("select * from ps_identity.get_membership($1, $2)", [user, org]);
const listMembers = (user: string, org: string) =>
  call("select * from ps_identity.list_org_members($1, $2)", [user, org]);
const preview = (hash: Buffer) => call("select * from ps_identity.preview_invitation($1)", [hash]);
const accept = async (hash: Buffer, user: string | null): Promise<Row> => {
  const { rows } = await call("select * from ps_identity.accept_invitation($1, $2)", [hash, user]);
  expect(rows).toHaveLength(1);
  return rows[0] ?? {};
};

async function memberCount(org: string, user?: string): Promise<number> {
  const { rows } = await fx.admin<{ n: string }>(
    `select count(*) as n from ps_app.memberships where organization_id = $1 and ($2::text is null or user_id = $2)`,
    [org, user ?? null],
  );
  return Number(rows[0]?.n);
}

async function invitationState(id: string) {
  const { rows } = await fx.admin<{ accepted_at: Date | null; accepted_by_user_id: string | null }>(
    "select accepted_at, accepted_by_user_id from ps_app.invitations where id = $1",
    [id],
  );
  return rows[0];
}

async function auditFor(org: string, action?: string) {
  const { rows } = await fx.admin<{
    action: string;
    actor_user_id: string | null;
    entity_type: string;
    entity_id: string;
    before: unknown;
    after: Record<string, unknown> | null;
  }>(
    `select action, actor_user_id, entity_type, entity_id, before, after from ps_app.audit_log
     where organization_id = $1 and ($2::text is null or action = $2) order by created_at, action`,
    [org, action ?? null],
  );
  return rows;
}

/** A fresh organisation with an admin and one invitation for the given email. */
async function freshInvite(email: string, role: "viewer" | "finance" = "viewer") {
  const org = await seedOrg(fx, `Org ${randomBytes(3).toString("hex")}`);
  const invite = await seedInvitation(fx, org, email, role);
  return { org, invite };
}

describe("list_my_memberships", () => {
  it("returns only that user's organisations, with the documented columns", async () => {
    const one = await listMine("user1");
    expect(one.columns).toEqual(["organization_id", "organization_name", "role"]);
    expect(one.rows).toEqual([
      { organization_id: w.orgA, organization_name: "Org A", role: "admin" },
    ]);

    const two = await listMine("user3");
    expect(two.rows).toEqual([
      { organization_id: w.orgB, organization_name: "Org B", role: "admin" },
    ]);

    const both = await listMine("user4");
    expect(both.rows).toEqual([
      { organization_id: w.orgA, organization_name: "Org A", role: "finance" },
      { organization_id: w.orgB, organization_name: "Org B", role: "program_manager" },
    ]);
  });

  it("returns nothing for a user without memberships, an unknown user and NULL", async () => {
    expect((await listMine("user5")).rows).toEqual([]);
    expect((await listMine("no-such-user")).rows).toEqual([]);
    expect((await listMine(null)).rows).toEqual([]);
  });
});

describe("get_membership", () => {
  it("returns the membership of that user in that organisation only", async () => {
    const mine = await getMembership("user1", w.orgA);
    expect(mine.columns).toEqual(["membership_id", "role"]);
    expect(mine.rows).toEqual([{ membership_id: w.memberships["A:user1"], role: "admin" }]);
    const dual = await getMembership("user4", w.orgB);
    expect(dual.rows).toEqual([
      { membership_id: w.memberships["B:user4"], role: "program_manager" },
    ]);
  });

  it("returns nothing for another organisation's id, an unknown organisation or an unknown user", async () => {
    expect((await getMembership("user1", w.orgB)).rows).toEqual([]);
    expect((await getMembership("user3", w.orgA)).rows).toEqual([]);
    expect((await getMembership("user5", w.orgA)).rows).toEqual([]);
    expect((await getMembership("user1", "33333333-3333-3333-3333-333333333333")).rows).toEqual([]);
    expect((await getMembership("no-such-user", w.orgA)).rows).toEqual([]);
  });
});

describe("list_org_members", () => {
  it("lists only the members of the organisation the caller belongs to, with exactly the documented columns", async () => {
    const result = await listMembers("user1", w.orgA);
    expect(result.columns).toEqual(["user_id", "name", "email", "role", "joined_at"]);
    expect(result.rows.map((r) => [r.user_id, r.name, r.email, r.role])).toEqual([
      ["user1", "Name of user1", "user1@example.test", "admin"],
      ["user2", "Name of user2", "user2@example.test", "viewer"],
      ["user4", "Name of user4", "user4@example.test", "finance"],
    ]);
    expect(result.rows.every((r) => r.joined_at instanceof Date)).toBe(true);
  });

  it("returns zero rows for another organisation's id, and never shows names or emails of people outside the caller's organisation", async () => {
    const foreign = await listMembers("user1", w.orgB);
    expect(foreign.rows).toEqual([]);
    expect(foreign.columns).toEqual(["user_id", "name", "email", "role", "joined_at"]);
    expect((await listMembers("user2", w.orgB)).rows).toEqual([]);

    const asA = JSON.stringify((await listMembers("user1", w.orgA)).rows);
    expect(asA).not.toContain("user3");
    expect(asA).not.toContain("user5");
    expect(asA).not.toContain("invitee");
    const asB = JSON.stringify((await listMembers("user3", w.orgB)).rows);
    expect(asB).not.toContain("user1");
    expect(asB).not.toContain("user2");
  });

  it("serves a person in two organisations each organisation's own members", async () => {
    const inA = await listMembers("user4", w.orgA);
    const inB = await listMembers("user4", w.orgB);
    expect(inA.rows.map((r) => r.user_id)).toEqual(["user1", "user2", "user4"]);
    expect(inB.rows.map((r) => r.user_id)).toEqual(["user3", "user4"]);
  });

  it("returns zero rows for a non-member, an unknown user and an unknown organisation", async () => {
    expect((await listMembers("user5", w.orgA)).rows).toEqual([]);
    expect((await listMembers("no-such-user", w.orgA)).rows).toEqual([]);
    expect((await listMembers("user1", "33333333-3333-3333-3333-333333333333")).rows).toEqual([]);
  });
});

describe("preview_invitation", () => {
  it("returns one row with the masked email for a valid invitation, and nothing else of it", async () => {
    const { rows, columns } = await preview(w.inviteA.hash);
    expect(columns).toEqual(["organization_name", "role", "masked_email", "expires_at"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_name: "Org A",
      role: "viewer",
      masked_email: "i***@example.test",
    });
    expect(rows[0]?.expires_at).toBeInstanceOf(Date);
    expect(JSON.stringify(rows)).not.toContain("invitee-a");
    expect((await preview(w.inviteB.hash)).rows[0]).toMatchObject({
      organization_name: "Org B",
      role: "finance",
      masked_email: "i***@example.test",
    });
  });

  it("returns zero rows for unknown, expired, revoked and used tokens", async () => {
    expect((await preview(sha256("unknown"))).rows).toEqual([]);
    const cases: [string, string][] = [
      ["expired", "expires_at = now() - interval '1 second'"],
      ["revoked", "revoked_at = now()"],
      ["used", "accepted_at = now(), accepted_by_user_id = 'user5'"],
    ];
    for (const [label, set] of cases) {
      const { invite } = await freshInvite(`${label}@example.test`);
      expect((await preview(invite.hash)).rows, `${label}: valid first`).toHaveLength(1);
      await fx.admin(`update ps_app.invitations set ${set} where id = $1`, [invite.id]);
      expect((await preview(invite.hash)).rows, label).toEqual([]);
    }
  });

  it("returns zero rows for a NULL hash, a short hash and the hash of the invitation id", async () => {
    expect((await call("select * from ps_identity.preview_invitation(null)", [])).rows).toEqual([]);
    expect((await preview(Buffer.alloc(5))).rows).toEqual([]);
    expect((await preview(Buffer.from(w.inviteA.id))).rows).toEqual([]);
  });
});

describe("accept_invitation", () => {
  it("has no email parameter and returns status, organization_id and role", async () => {
    const { rows } = await fx.admin<{ args: string }>(
      `select pg_get_function_identity_arguments(p.oid) as args from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'ps_identity' and p.proname = 'accept_invitation'`,
    );
    expect(rows).toEqual([{ args: "p_token_hash bytea, p_user_id text" }]);
    const { org, invite } = await freshInvite("columns@example.test");
    await seedUser(fx, "col-user", "columns@example.test");
    const out = await call("select * from ps_identity.accept_invitation($1, $2)", [
      invite.hash,
      "col-user",
    ]);
    expect(out.columns).toEqual(["status", "organization_id", "role"]);
    expect(out.rows).toEqual([{ status: "accepted", organization_id: org, role: "viewer" }]);
  });

  it("accepts: adds the membership with the invitation's role, consumes the invitation, writes audit rows", async () => {
    const { org, invite } = await freshInvite("accept1@example.test", "finance");
    await seedUser(fx, "acc1", "accept1@example.test");
    expect(await accept(invite.hash, "acc1")).toEqual({
      status: "accepted",
      organization_id: org,
      role: "finance",
    });
    const m = await fx.admin<{ id: string; role: string }>(
      "select id, role from ps_app.memberships where organization_id = $1 and user_id = 'acc1'",
      [org],
    );
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]?.role).toBe("finance");
    const state = await invitationState(invite.id);
    expect(state?.accepted_by_user_id).toBe("acc1");
    expect(state?.accepted_at).toBeInstanceOf(Date);

    const audit = await auditFor(org);
    expect(audit.map((a) => a.action).sort()).toEqual(["invitation.accepted", "member.added"]);
    const accepted = audit.find((a) => a.action === "invitation.accepted");
    const added = audit.find((a) => a.action === "member.added");
    expect(accepted).toMatchObject({
      actor_user_id: "acc1",
      entity_type: "invitation",
      entity_id: invite.id,
      before: null,
      after: {
        invitation_id: invite.id,
        membership_id: m.rows[0]?.id,
        accepted_by_user_id: "acc1",
        role: "finance",
      },
    });
    expect(added).toMatchObject({
      actor_user_id: "acc1",
      entity_type: "membership",
      entity_id: m.rows[0]?.id,
      before: null,
      after: {
        membership_id: m.rows[0]?.id,
        user_id: "acc1",
        role: "finance",
        invitation_id: invite.id,
      },
    });
    // Identifiers and the role only: never an email or a name.
    const text = JSON.stringify(audit);
    expect(text).not.toContain("@");
    expect(text).not.toContain("accept1");
    expect(text).not.toContain("Name of");
  });

  it("matches the email case-insensitively", async () => {
    const { org, invite } = await freshInvite("mixed.case@example.test");
    await seedUser(fx, "mixed", "Mixed.Case@Example.TEST");
    expect(await accept(invite.hash, "mixed")).toMatchObject({
      status: "accepted",
      organization_id: org,
    });
  });

  it("returns already_accepted for the same user's retry and changes nothing", async () => {
    const { org, invite } = await freshInvite("retry@example.test");
    await seedUser(fx, "retry", "retry@example.test");
    expect((await accept(invite.hash, "retry")).status).toBe("accepted");
    const before = await auditFor(org);
    expect(await accept(invite.hash, "retry")).toEqual({
      status: "already_accepted",
      organization_id: org,
      role: "viewer",
    });
    expect(await memberCount(org, "retry")).toBe(1);
    expect(await auditFor(org)).toHaveLength(before.length);
  });

  it("returns email_mismatch, creates no membership and consumes nothing", async () => {
    const { org, invite } = await freshInvite("right@example.test");
    await seedUser(fx, "wrong", "wrong@example.test");
    expect(await accept(invite.hash, "wrong")).toEqual({
      status: "email_mismatch",
      organization_id: null,
      role: null,
    });
    expect(await memberCount(org)).toBe(0);
    expect((await invitationState(invite.id))?.accepted_at).toBeNull();
    expect(await auditFor(org)).toEqual([]);
    // The right person can still accept it afterwards.
    await seedUser(fx, "right", "right@example.test");
    expect((await accept(invite.hash, "right")).status).toBe("accepted");
  });

  it("returns not_found for an unknown token hash and for an unknown or NULL user", async () => {
    const empty = { organization_id: null, role: null };
    expect(await accept(sha256("never issued"), "user1")).toEqual({
      status: "not_found",
      ...empty,
    });
    expect(await accept(w.inviteA.hash, "no-such-user")).toEqual({ status: "not_found", ...empty });
    expect(await accept(w.inviteA.hash, null)).toEqual({ status: "not_found", ...empty });
    expect(
      (await call("select * from ps_identity.accept_invitation(null, 'user1')", [])).rows,
    ).toEqual([{ status: "not_found", ...empty }]);
    expect(await memberCount(w.orgA)).toBe(3);
  });

  it("returns expired and revoked without consuming anything", async () => {
    for (const [status, set] of [
      ["expired", "expires_at = now() - interval '1 minute'"],
      ["revoked", "revoked_at = now()"],
    ] as const) {
      const { org, invite } = await freshInvite(`${status}@example.test`);
      await seedUser(fx, status, `${status}@example.test`);
      await fx.admin(`update ps_app.invitations set ${set} where id = $1`, [invite.id]);
      expect(await accept(invite.hash, status)).toEqual({
        status,
        organization_id: null,
        role: null,
      });
      expect(await memberCount(org)).toBe(0);
      expect((await invitationState(invite.id))?.accepted_at).toBeNull();
      expect(await auditFor(org)).toEqual([]);
    }
  });

  it("returns used when someone else already consumed it (the first acceptor's email changed since)", async () => {
    const { org, invite } = await freshInvite("shared@example.test");
    await seedUser(fx, "first", "shared@example.test");
    expect((await accept(invite.hash, "first")).status).toBe("accepted");
    // The first acceptor changes their email; a second person now holds the invited address.
    await fx.admin(`update ps_auth."user" set email = 'first-new@example.test' where id = 'first'`);
    await seedUser(fx, "second", "shared@example.test");
    expect(await accept(invite.hash, "second")).toEqual({
      status: "used",
      organization_id: null,
      role: null,
    });
    expect(await memberCount(org, "second")).toBe(0);
    expect((await invitationState(invite.id))?.accepted_by_user_id).toBe("first");
    // Anybody else on a used invitation gets email_mismatch, which says nothing about its state.
    await seedUser(fx, "third", "third@example.test");
    expect((await accept(invite.hash, "third")).status).toBe("email_mismatch");
  });

  it("returns already_member without consuming the invitation", async () => {
    const { org, invite } = await freshInvite("member@example.test");
    await seedUser(fx, "member", "member@example.test");
    await seedMember(fx, org, "member", "finance");
    expect(await accept(invite.hash, "member")).toEqual({
      status: "already_member",
      organization_id: org,
      role: "finance",
    });
    expect((await invitationState(invite.id))?.accepted_at).toBeNull();
    expect(await memberCount(org, "member")).toBe(1);
    expect(await auditFor(org)).toEqual([]);
  });

  it("never produces a membership in another organisation, even for a person who belongs to it", async () => {
    // user4 belongs to A and B. An invitation of a third organisation, addressed to user4, adds that organisation only.
    const { org, invite } = await freshInvite("user4@example.test", "viewer");
    const before = [await memberCount(w.orgA), await memberCount(w.orgB)];
    expect(await accept(invite.hash, "user4")).toMatchObject({
      status: "accepted",
      organization_id: org,
    });
    expect([await memberCount(w.orgA), await memberCount(w.orgB)]).toEqual(before);
    expect(await memberCount(org, "user4")).toBe(1);
    // An invitation of A addressed to a person who is only in B: they join A and nothing changes in B.
    await seedUser(fx, "b-only", "b-only@example.test");
    await seedMember(fx, w.orgB, "b-only", "viewer");
    const inviteForA = await seedInvitation(fx, w.orgA, "b-only@example.test", "viewer");
    const bBefore = await memberCount(w.orgB);
    expect(await accept(inviteForA.hash, "b-only")).toMatchObject({
      status: "accepted",
      organization_id: w.orgA,
    });
    expect(await memberCount(w.orgB)).toBe(bBefore);
    const listed = await listMine("b-only");
    expect(listed.rows.map((r) => r.organization_id).sort()).toEqual([w.orgA, w.orgB].sort());
    // Audit rows of an acceptance land in the invitation's organisation only.
    expect(
      (await auditFor(w.orgB, "invitation.accepted")).filter((a) => a.actor_user_id === "b-only"),
    ).toEqual([]);
  });

  it("lets 10 simultaneous accepts of one token by the same user produce exactly one acceptance", async () => {
    const { org, invite } = await freshInvite("race@example.test");
    await seedUser(fx, "racer", "race@example.test");
    const results = await Promise.all(
      Array.from({ length: 10 }, () => accept(invite.hash, "racer")),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === "accepted")).toHaveLength(1);
    expect(statuses.filter((s) => s === "already_accepted")).toHaveLength(9);
    expect(await memberCount(org, "racer")).toBe(1);
    const audit = await auditFor(org);
    expect(audit.filter((a) => a.action === "invitation.accepted")).toHaveLength(1);
    expect(audit.filter((a) => a.action === "member.added")).toHaveLength(1);
  });

  it("lets two users with different emails race for one invitation: one accepted, one email_mismatch", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { org, invite } = await freshInvite(`duel${round}@example.test`);
      await seedUser(fx, `duel-right-${round}`, `duel${round}@example.test`);
      await seedUser(fx, `duel-wrong-${round}`, `other${round}@example.test`);
      const results = await Promise.all([
        accept(invite.hash, `duel-right-${round}`),
        accept(invite.hash, `duel-wrong-${round}`),
      ]);
      expect(results.map((r) => r.status).sort(), `round ${round}`).toEqual([
        "accepted",
        "email_mismatch",
      ]);
      expect(await memberCount(org)).toBe(1);
      expect(await memberCount(org, `duel-right-${round}`)).toBe(1);
    }
  });

  it("lets two invitations to one organisation for the same person race: one accepted, the other already_member and unconsumed", async () => {
    for (let round = 0; round < 5; round += 1) {
      const org = await seedOrg(fx, `Org twin ${round}`);
      await seedUser(fx, `twin-${round}`, `twin${round}@example.test`);
      const one: SeededInvitation = await seedInvitation(
        fx,
        org,
        `twin${round}@example.test`,
        "viewer",
      );
      const two: SeededInvitation = await seedInvitation(
        fx,
        org,
        `twin${round}@example.test`,
        "finance",
      );
      const results = await Promise.all([
        accept(one.hash, `twin-${round}`),
        accept(two.hash, `twin-${round}`),
      ]);
      expect(results.map((r) => r.status).sort(), `round ${round}`).toEqual([
        "accepted",
        "already_member",
      ]);
      expect(await memberCount(org)).toBe(1);
      const consumed = [await invitationState(one.id), await invitationState(two.id)].filter(
        (s) => s?.accepted_at,
      );
      expect(consumed).toHaveLength(1);
      expect(await auditFor(org, "member.added")).toHaveLength(1);
    }
  });
});

describe("create_organization", () => {
  const createAsMigrator = (user: string | null, name: string | null) =>
    oneShot<{ id: string }>(
      fx.migratorUrl,
      "select ps_identity.create_organization($1, $2) as id",
      [user, name],
    );
  const createAsApp = (user: string, name: string) =>
    oneShot<{ id: string }>(appUrl, "select ps_identity.create_organization($1, $2) as id", [
      user,
      name,
    ]);

  it("is denied to the app role by default (SQLSTATE 42501) and to PUBLIC and the auth role", async () => {
    await expect(createAsApp("user1", "Denied Org")).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("permission denied for function create_organization"),
    });
    await expect(
      oneShot(
        fx.urlFor(fx.roles.auth),
        "select ps_identity.create_organization('user1', 'Denied Org')",
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await fx.admin<{ who: string; ok: boolean }>(
      `select r.rolname as who, has_function_privilege(r.oid, 'ps_identity.create_organization(text, text)', 'EXECUTE') as ok
       from pg_roles r where r.rolname = any($1) order by 1`,
      [[fx.roles.app, fx.roles.auth, fx.migrator]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.who, r.ok]))).toEqual({
      [fx.roles.app]: false,
      [fx.roles.auth]: false,
      [fx.migrator]: true,
    });
    expect(
      await fx.admin("select 1 from ps_app.organizations where name = 'Denied Org'"),
    ).toMatchObject({
      rowCount: 0,
    });
  });

  it("can be called by the migration role: organisation, first Admin membership, two audit rows", async () => {
    const { rows } = await createAsMigrator("user5", "Org via migrator");
    const org = rows[0]?.id ?? "";
    expect(org).toMatch(/^[0-9a-f]{8}-/);
    const o = await fx.admin<{ name: string; created_by_user_id: string }>(
      "select name, created_by_user_id from ps_app.organizations where id = $1",
      [org],
    );
    expect(o.rows).toEqual([{ name: "Org via migrator", created_by_user_id: "user5" }]);
    const m = await fx.admin<{ user_id: string; role: string }>(
      "select user_id, role from ps_app.memberships where organization_id = $1",
      [org],
    );
    expect(m.rows).toEqual([{ user_id: "user5", role: "admin" }]);
    const audit = await auditFor(org);
    expect(audit.map((a) => a.action).sort()).toEqual(["member.added", "organization.created"]);
    expect(audit.every((a) => a.actor_user_id === "user5")).toBe(true);
    expect(audit.find((a) => a.action === "organization.created")).toMatchObject({
      entity_type: "organization",
      entity_id: org,
      before: null,
      after: { organization_id: org, created_by_user_id: "user5" },
    });
    expect(audit.find((a) => a.action === "member.added")).toMatchObject({
      entity_type: "membership",
      after: { user_id: "user5", role: "admin" },
    });
    const text = JSON.stringify(audit);
    expect(text).not.toContain("@");
    expect(text).not.toContain("Org via migrator");
    expect((await listMine("user5")).rows).toEqual([
      { organization_id: org, organization_name: "Org via migrator", role: "admin" },
    ]);
  });

  it("trims the name and validates it (SQLSTATE 22023) and the user (SQLSTATE P0002), creating nothing on failure", async () => {
    const before = await fx.admin<{ n: string }>("select count(*) as n from ps_app.organizations");
    const trimmed = await createAsMigrator("user1", "  Padded Name \t");
    const stored = await fx.admin<{ name: string }>(
      "select name from ps_app.organizations where id = $1",
      [trimmed.rows[0]?.id],
    );
    expect(stored.rows[0]?.name).toBe("Padded Name");
    const maxLength = await createAsMigrator("user1", "n".repeat(200));
    expect(maxLength.rows[0]?.id).toBeTruthy();

    const count = async () =>
      Number(
        (await fx.admin<{ n: string }>("select count(*) as n from ps_app.organizations")).rows[0]
          ?.n,
      );
    const afterGood = await count();
    expect(afterGood).toBe(Number(before.rows[0]?.n) + 2);
    for (const name of ["", "   ", "\t \n", "n".repeat(201), null]) {
      await expect(createAsMigrator("user1", name)).rejects.toMatchObject({
        code: "22023",
        message: "organization name must be 1 to 200 characters",
      });
    }
    for (const user of ["no-such-user", "", null]) {
      await expect(createAsMigrator(user, "Valid Name")).rejects.toMatchObject({
        code: "P0002",
        message: "user not found",
      });
    }
    expect(await count()).toBe(afterGood);
  });

  it("works for the app role after the grant that tools/db-dev/local-grants.mjs makes (local development only)", async () => {
    await fx.admin(
      `grant execute on function ps_identity.create_organization(text, text) to ${pg.escapeIdentifier(fx.roles.app)}`,
    );
    const { rows } = await createAsApp("user2", "Org via app role");
    const org = rows[0]?.id ?? "";
    expect(await auditFor(org)).toHaveLength(2);
    expect((await getMembership("user2", org)).rows).toMatchObject([{ role: "admin" }]);
    // Still the same narrow function: the app role gets no new reach into other organisations.
    expect((await listMembers("user2", w.orgB)).rows).toEqual([]);
    // The grant can be taken away again.
    await fx.admin(
      `revoke execute on function ps_identity.create_organization(text, text) from ${pg.escapeIdentifier(fx.roles.app)}`,
    );
    await expect(createAsApp("user2", "Org again")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("the functions as a set", () => {
  it("are the six of ADR 0024, each executable by the app role except create_organization", async () => {
    const { rows } = await fx.admin<{ name: string; app: boolean }>(
      `select p.proname as name, has_function_privilege($1, p.oid, 'EXECUTE') as app
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'ps_identity' order by 1`,
      [fx.roles.app],
    );
    expect(rows).toEqual([
      { name: "accept_invitation", app: true },
      { name: "create_organization", app: false },
      { name: "get_membership", app: true },
      { name: "list_my_memberships", app: true },
      { name: "list_org_members", app: true },
      { name: "preview_invitation", app: true },
    ]);
  });

  it("run as the definer role, whatever the caller", async () => {
    const { rows } = await fx.admin<{ owner: string; secdef: boolean; config: string[] }>(
      `select pg_get_userbyid(p.proowner) as owner, p.prosecdef as secdef, p.proconfig as config
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ps_identity'`,
    );
    expect(rows).toHaveLength(6);
    for (const r of rows) {
      expect(r.owner).toBe(fx.roles.definer);
      expect(r.secdef).toBe(true);
      expect(r.config).toEqual(["search_path=pg_catalog, pg_temp"]);
    }
  });

  it("cannot be tricked by a schema or function the caller creates in a search_path it controls", async () => {
    // The app role cannot create objects in ps_app or ps_identity, and a pg_temp table named like ours is not used.
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      const baseline = (await listMine("user1")).rows.map((r) => r.organization_id);
      expect(baseline).toContain(w.orgA);
      await client.query(
        "create temp table memberships (user_id text, organization_id uuid, id uuid, role text)",
      );
      const fake = await client.query(
        "insert into pg_temp.memberships values ('user1', gen_random_uuid(), gen_random_uuid(), 'admin') returning organization_id",
      );
      await client.query("set search_path = pg_temp, public");
      const { rows } = await client.query("select * from ps_identity.list_my_memberships('user1')");
      const seen = rows.map((r: Row) => r.organization_id);
      expect(seen).toEqual(baseline);
      expect(seen).not.toContain(fake.rows[0]?.organization_id);
      await expect(client.query("create table ps_app.evil (id int)")).rejects.toMatchObject({
        code: "42501",
      });
      await expect(
        client.query("create function ps_identity.evil() returns int language sql as 'select 1'"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.end();
    }
  });
});
