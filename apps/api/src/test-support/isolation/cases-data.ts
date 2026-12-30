// The entries of the API isolation registry (P1-11). See cases.ts for what each kind means and how the meta-test uses
// this list. To cover a NEW route: add its key here (copy the closest entry); the meta-test fails by route name until you do.
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { seedInvitation } from "../../../../../packages/db/src/test-support/identity.js";
import { signUp, uniqueEmail } from "../auth-harness.js";
import type { CaseRegistry, CoveredCase, Tools } from "./cases.js";
import { SHARED_EMAIL } from "./world.js";

const maskEmail = (email: string): string => {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 1)}***@${domain}`;
};

const idsOf = (rows: unknown, key: string): string[] =>
  ((rows ?? []) as Record<string, string>[]).map((r) => r[key] ?? "");

const AUTH_COVERED: Omit<CoveredCase, "kind"> = {
  reason:
    "Better Auth works on the credential tables of ps_auth only, for the session's own person. The app role has no privilege in ps_auth and the auth role none in ps_app (so no organisation data is reachable from it), and sessions are per person.",
  by: [
    {
      file: "packages/db/src/identity-schema.db.test.ts",
      title: "denies the app role everything in ps_auth (SQLSTATE 42501)",
    },
    {
      file: "packages/db/src/identity-schema.db.test.ts",
      title: "denies the auth role everything in ps_app (SQLSTATE 42501)",
    },
  ],
};

/** The cursor of the first page of one organisation's list, used against the other organisation's list. */
async function crossCursor(t: Tools, path: "/v1/invitations" | "/v1/audit-log", itemsKey: string) {
  const { w } = t;
  const before = await t.all();
  for (const [from, to] of [
    ["A", "B"],
    ["B", "A"],
  ] as const) {
    const first = await t.call(
      w.c.both,
      { method: "get", path: `${path}?limit=1` },
      w.org(from).id,
    );
    expect(first.status).toBe(200);
    const cursor = (first.body as { nextCursor: string | null }).nextCursor;
    expect(cursor, `${path} in ${from} has a second page`).not.toBeNull();
    const res = await t.call(
      w.c.both,
      { method: "get", path: `${path}?limit=100&cursor=${encodeURIComponent(cursor ?? "")}` },
      w.org(to).id,
    );
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    for (const own of w.exclusive(from))
      expect(text, `${from}'s ${own} in ${to}'s page`).not.toContain(own);
    const ids = idsOf((res.body as Record<string, unknown>)[itemsKey], "id");
    const allowed =
      path === "/v1/invitations" ? w.org(to).invitations.map((i) => i.id) : w.org(to).auditIds;
    for (const id of ids) expect(allowed, `${path} item ${id}`).toContain(id);
  }
  expect(await t.all()).toEqual(before);
}

export const CASES: CaseRegistry = {
  // --- public routes with no tenant data -------------------------------------------------------------------------
  "GET /v1/health": {
    kind: "public",
    note: "liveness only; no tenant string appears whatever organisation header is sent",
    path: "/v1/health",
  },
  "GET /v1/openapi.json": {
    kind: "public",
    note: "the API description holds no organisation data",
    path: "/v1/openapi.json",
  },

  // --- the caller's own data -------------------------------------------------------------------------------------
  "GET /v1/me": {
    kind: "custom",
    note: "the caller's own profile, whatever organisation header is sent (the header is not read)",
    run: async (t) => {
      const { w } = t;
      const before = await t.all();
      for (const org of [null, w.A.id, w.B.id, randomUUID()]) {
        const res = await t.call(w.c.both, { method: "get", path: "/v1/me" }, org);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          id: w.c.both.userId,
          name: expect.any(String),
          email: w.c.both.email,
        });
        expect(JSON.stringify(res.body)).not.toContain(w.twin.email);
      }
      expect(await t.all()).toEqual(before);
    },
  },
  "GET /v1/organizations": {
    kind: "custom",
    note: "each person sees only the organisations they belong to; a header naming another organisation changes nothing",
    run: async (t) => {
      const { w } = t;
      const before = await t.all();
      const listOf = async (who: typeof w.c.adminA, header: string | null) => {
        const res = await t.call(who, { method: "get", path: "/v1/organizations" }, header);
        expect(res.status).toBe(200);
        return Object.fromEntries(
          (res.body as { organizations: { id: string; role: string }[] }).organizations.map((o) => [
            o.id,
            o.role,
          ]),
        );
      };
      for (const header of [null, w.A.id, w.B.id]) {
        const a = await listOf(w.c.adminA, header);
        expect([a[w.A.id], a[w.B.id]], `adminA, header ${String(header)}`).toEqual([
          "admin",
          undefined,
        ]);
        const b = await listOf(w.c.adminB, header);
        expect([b[w.A.id], b[w.B.id]], `adminB, header ${String(header)}`).toEqual([
          undefined,
          "admin",
        ]);
        const both = await listOf(w.c.both, header);
        expect([both[w.A.id], both[w.B.id]], `both, header ${String(header)}`).toEqual([
          "admin",
          "admin",
        ]);
        const viewer = await listOf(w.c.viewerA, header);
        expect([viewer[w.A.id], viewer[w.B.id]]).toEqual(["viewer", undefined]);
        expect(await listOf(w.c.outsider, header)).toEqual({});
      }
      expect(await t.all()).toEqual(before);
    },
  },

  // --- organisation routes: reads ---------------------------------------------------------------------------------
  "GET /v1/organization": {
    kind: "org",
    note: "the organisation of the header and the caller's role in it",
    request: () => ({ method: "get", path: "/v1/organization" }),
    okStatus: 200,
    listed: (body) => [(body as { organization: { id: string } }).organization.id],
    expected: async (t, which) => [t.w.org(which).id],
  },
  "GET /v1/members": {
    kind: "org",
    note: "the members of the organisation of the header: the same two people appear in both, each with their own row",
    request: () => ({ method: "get", path: "/v1/members" }),
    okStatus: 200,
    listed: (body) => idsOf((body as { members: unknown }).members, "userId"),
    expected: async (t, which) => t.w.org(which).userIds,
  },
  "GET /v1/invitations": {
    kind: "org",
    note: "the invitations of the organisation of the header; the same invited email in both stays in its own organisation",
    request: () => ({ method: "get", path: "/v1/invitations?limit=100" }),
    okStatus: 200,
    listed: (body) => idsOf((body as { invitations: unknown }).invitations, "id"),
    expected: async (t, which) => t.w.org(which).invitations.map((i) => i.id),
    extra: (t) => crossCursor(t, "/v1/invitations", "invitations"),
  },
  "GET /v1/audit-log": {
    kind: "org",
    note: "the audit log of the organisation of the header; equal timestamps and a shared entity id do not mix them",
    request: () => ({ method: "get", path: "/v1/audit-log?limit=100" }),
    okStatus: 200,
    listed: (body) => idsOf((body as { items: unknown }).items, "id"),
    expected: async (t, which) => t.w.org(which).auditIds,
    extra: (t) => crossCursor(t, "/v1/audit-log", "items"),
  },

  // --- organisation routes: changes ------------------------------------------------------------------------------
  "POST /v1/invitations": {
    kind: "org",
    note: "creates an invitation in the organisation of the header only, also for an email that the other organisation already invited",
    request: () => ({
      method: "post",
      path: "/v1/invitations",
      body: { email: SHARED_EMAIL, role: "viewer" },
    }),
    okStatus: 201,
  },
  "PATCH /v1/members/:userId": {
    kind: "org",
    note: "changes a role of the header's organisation; another organisation's member is a 404; a person in both changes in one only",
    request: (id) => ({
      method: "patch",
      path: `/v1/members/${id}`,
      body: { role: "program_manager" },
    }),
    target: (w, which) => (which === "A" ? w.onlyA.userId : w.onlyB.userId),
    unknown: () => `no-such-user-${randomUUID()}`,
    okStatus: 200,
    twin: { status: 200 },
  },
  "DELETE /v1/members/:userId": {
    kind: "org",
    note: "removes a member of the header's organisation; another organisation's member is a 404; a person in both is removed from one only",
    request: (id) => ({ method: "delete", path: `/v1/members/${id}` }),
    target: (w, which) => (which === "A" ? w.onlyA.userId : w.onlyB.userId),
    unknown: () => `no-such-user-${randomUUID()}`,
    okStatus: 204,
    twin: { status: 204 },
  },
  "POST /v1/invitations/:invitationId/revoke": {
    kind: "org",
    note: "revokes an invitation of the header's organisation; another organisation's invitation id is a 404",
    request: (id) => ({ method: "post", path: `/v1/invitations/${id}/revoke` }),
    target: (w, which) => w.org(which).invitations[1]?.id ?? "",
    unknown: () => randomUUID(),
    okStatus: 200,
  },
  "POST /v1/members/:userId/reset-links": {
    kind: "org",
    note: "creates a reset link for a member of the header's organisation; another organisation's member is a 404; a person in both is refused (409) without saying why",
    request: (id) => ({ method: "post", path: `/v1/members/${id}/reset-links` }),
    target: (w, which) => (which === "A" ? w.onlyA.userId : w.onlyB.userId),
    unknown: () => `no-such-user-${randomUUID()}`,
    okStatus: 201,
    twin: { status: 409 },
  },

  // --- token routes ------------------------------------------------------------------------------------------------
  "POST /v1/invitations/preview": {
    kind: "custom",
    note: "a token shows its own invitation and nothing else, whatever organisation header is sent",
    run: async (t) => {
      const { w } = t;
      const before = await t.all();
      for (const which of ["A", "B"] as const) {
        const other = which === "A" ? "B" : "A";
        for (const invitation of w.org(which).invitations) {
          const res = await t.call(
            null,
            { method: "post", path: "/v1/invitations/preview", body: { token: invitation.token } },
            w.org(other).id,
          );
          expect(res.status).toBe(200);
          const body = res.body as {
            organizationName: string;
            role: string;
            maskedEmail: string;
            expiresAt: string;
          };
          expect(Object.keys(body).sort()).toEqual([
            "expiresAt",
            "maskedEmail",
            "organizationName",
            "role",
          ]);
          expect(body.role).toBe(invitation.role);
          expect(body.maskedEmail).toBe(maskEmail(invitation.email));
          expect(
            Math.abs(new Date(body.expiresAt).getTime() - new Date(invitation.expiresAt).getTime()),
          ).toBeLessThan(2);
          // No identifier of either organisation, and nothing exclusive to the other one.
          const text = JSON.stringify(res.body);
          for (const secret of [w.A.id, w.B.id, ...w.exclusive(other)])
            expect(text).not.toContain(secret);
        }
      }
      // A token that exists nowhere, and the other organisation's token with one character changed: the same 404.
      const stranger = await t.call(
        null,
        { method: "post", path: "/v1/invitations/preview", body: { token: "x".repeat(43) } },
        null,
      );
      const changed = await t.call(
        null,
        {
          method: "post",
          path: "/v1/invitations/preview",
          body: {
            token: `${w.A.invitations[0]?.token.slice(0, -1)}${w.A.invitations[0]?.token.endsWith("a") ? "b" : "a"}`,
          },
        },
        w.B.id,
      );
      expect([stranger.status, changed.status]).toEqual([404, 404]);
      expect(changed.body).toEqual({
        error: { ...(stranger.body as { error: object }).error, requestId: expect.any(String) },
      });
      expect(await t.all()).toEqual(before);
    },
  },
  "POST /v1/invitations/accept": {
    kind: "custom",
    note: "a token joins its own organisation only (the header is not read); the wrong person's email gets nothing",
    run: async (t) => {
      const { w, h } = t;
      const memberOf = async (userId: string): Promise<string[]> =>
        (
          await h.fx.admin<{ organization_id: string }>(
            "select organization_id from ps_app.memberships where user_id = $1",
            [userId],
          )
        ).rows.map((r) => r.organization_id);
      const p = await signUp(h, { email: uniqueEmail("joiner") });
      const q = await signUp(h, { email: uniqueEmail("wrong") });
      // P is invited to BOTH organisations, with different roles; Q is invited to neither.
      const inA = await seedInvitation(h.fx, w.A.id, p.email, "viewer", w.c.adminA.userId);
      const inB = await seedInvitation(h.fx, w.B.id, p.email, "finance", w.c.adminB.userId);

      // Q holds B's token but has another email: refused, nothing created, nothing consumed.
      const before = await t.all();
      const wrong = await t.call(
        q,
        { method: "post", path: "/v1/invitations/accept", body: { token: inB.token } },
        w.A.id,
      );
      expect(wrong.status).toBe(403);
      expect(await memberOf(q.userId)).toEqual([]);
      expect(await t.all()).toEqual(before);

      // P accepts B's token while the header names A: they join B only, as finance, and A's invitation stays pending.
      const joined = await t.call(
        p,
        { method: "post", path: "/v1/invitations/accept", body: { token: inB.token } },
        w.A.id,
      );
      expect(joined.status).toBe(200);
      expect(joined.body).toEqual({ organizationId: w.B.id, role: "finance" });
      expect(await memberOf(p.userId)).toEqual([w.B.id]);
      const pending = await h.fx.admin<{ accepted_at: string | null }>(
        "select accepted_at from ps_app.invitations where id = $1",
        [inA.id],
      );
      expect(pending.rows[0]?.accepted_at).toBeNull();
      // And A's membership list does not contain P.
      const members = await t.call(w.c.adminA, { method: "get", path: "/v1/members" }, w.A.id);
      expect(JSON.stringify(members.body)).not.toContain(p.userId);
    },
  },

  // --- covered by an existing test --------------------------------------------------------------------------------
  "POST /v1/reset-links/use": {
    kind: "covered",
    reason:
      "Public; the secret inside the token is the only credential and it is bound to its own link, organisation and person: a secret that does not belong to the link, a tampered token and an unknown link are the same generic 400 and change nothing.",
    by: [
      {
        file: "apps/api/src/reset-links/reset-links.db.test.ts",
        title: "a secret is bound to its own link, organisation and person",
      },
      {
        file: "apps/api/src/reset-links/reset-links.db.test.ts",
        title: "tampered and malformed tokens are the generic failure and change nothing",
      },
    ],
  },
  "GET /v1/auth/reset-password/:token": {
    kind: "covered",
    reason:
      "Blocked before Better Auth: always the generic 404, also with a real secret, and it consumes nothing.",
    by: [
      {
        file: "apps/api/src/reset-links/reset-links.db.test.ts",
        title: "answers 404 with a real secret from an API-created link",
      },
    ],
  },
  "POST /v1/auth/sign-up/email": { kind: "covered", ...AUTH_COVERED },
  "POST /v1/auth/sign-in/email": { kind: "covered", ...AUTH_COVERED },
  "POST /v1/auth/sign-out": { kind: "covered", ...AUTH_COVERED },
  "GET /v1/auth/get-session": { kind: "covered", ...AUTH_COVERED },
  "POST /v1/auth/change-password": { kind: "covered", ...AUTH_COVERED },
};
