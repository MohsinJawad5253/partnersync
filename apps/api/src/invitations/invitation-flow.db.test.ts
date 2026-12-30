// The whole identity flow over real HTTP with SIGNUP_MODE=invitation (the hosted setting), directly and through the
// PgBouncer twin: bootstrap an organisation, the Admin signs in and invites, the invitee signs up with the invitation and
// accepts, the Admin changes the role and removes the person, and the person loses access on the very next request.
// Also: sign-up succeeds but acceptance fails (the invitation was revoked in between) and the person retries.
// Everything is synthetic: example.test addresses, throwaway passwords, made-up organisation names.
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBootstrap } from "../bootstrap.js";
import { testEnv } from "../test-support/app.js";
import {
  PASSWORD,
  createHarness,
  signIn,
  signUp,
  uniqueEmail,
  type Harness,
  type SignedUp,
} from "../test-support/auth-harness.js";

interface ErrorBody {
  error: { code: string; message: string };
}
type Method = "get" | "post" | "patch" | "delete";

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("the identity flow with sign-up by invitation only, database %s", (_label, pooled) => {
  let h: Harness;
  const secrets: string[] = [];

  beforeAll(async () => {
    h = await createHarness({ pooled, signupMode: "invitation" });
  });
  afterAll(async () => {
    await h?.dispose();
  });

  const call = (
    method: Method,
    path: string,
    bearer: string | null,
    org: string | null,
    body?: Record<string, unknown>,
  ) => {
    const req = request(h.app)[method](path);
    if (bearer !== null) req.set("Authorization", `Bearer ${bearer}`);
    if (org !== null) req.set(ORGANIZATION_HEADER, org);
    return body === undefined ? req : req.send(body);
  };

  /** The bootstrap script, as the owner would run it; returns the organisation and the Admin who can sign in. */
  const bootstrapAdmin = async (): Promise<{ org: string; userId: string; bearer: string }> => {
    const email = uniqueEmail("founder");
    const out: string[] = [];
    const code = await runBootstrap(
      {
        ...testEnv({
          DATABASE_URL: h.config.databaseUrl,
          AUTH_DATABASE_URL: h.config.authDatabaseUrl,
          BETTER_AUTH_SECRET: h.config.authSecret,
          SIGNUP_MODE: "invitation",
        }),
        BOOTSTRAP_ORG_NAME: "Flow Organisation",
        BOOTSTRAP_ADMIN_EMAIL: email,
        BOOTSTRAP_ADMIN_PASSWORD: PASSWORD,
        BOOTSTRAP_DATABASE_URL: h.fx.migratorUrl,
      },
      { out: (l) => void out.push(l), err: () => undefined },
    );
    expect(code).toBe(0);
    const org = out[0]?.split("=")[1] ?? "";
    const userId = out[1]?.split("=")[1] ?? "";
    const session = await signIn(h, email, PASSWORD);
    expect(session.status).toBe(200);
    secrets.push(email);
    return { org, userId, bearer: session.bearer };
  };

  const invite = async (bearer: string, org: string, email: string, role: string) => {
    const res = await call("post", "/v1/invitations", bearer, org, { email, role });
    expect(res.status).toBe(201);
    const body = res.body as { id: string; token: string };
    secrets.push(body.token, email);
    return body;
  };

  const signUpInvited = (email: string, token: string): Promise<SignedUp> =>
    signUp(h, { email, invitationToken: token });

  it("bootstrap, invite, sign up, accept, change role, remove, and lose access on the next request", async () => {
    const admin = await bootstrapAdmin();
    const inviteeEmail = uniqueEmail("invitee");

    // 1. The Admin invites. The token is in this response only.
    const created = await invite(admin.bearer, admin.org, inviteeEmail, "program_manager");

    // 2. Anyone with the link can see what it is for (masked), without signing in.
    const preview = await request(h.app)
      .post("/v1/invitations/preview")
      .send({ token: created.token });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      organizationName: "Flow Organisation",
      role: "program_manager",
      maskedEmail: `${inviteeEmail[0]}***@example.test`,
    });

    // 3. Sign-up is closed without an invitation, and open with this one (and only for this address).
    const refused = await request(h.app)
      .post("/v1/auth/sign-up/email")
      .send({ name: "Stranger", email: uniqueEmail("stranger"), password: PASSWORD });
    expect(refused.status).toBe(400);
    const invitee = await signUpInvited(inviteeEmail, created.token);
    // Signing up consumed nothing: the invitation can still be previewed, and the person is in no organisation yet.
    expect(
      (await request(h.app).post("/v1/invitations/preview").send({ token: created.token })).status,
    ).toBe(200);
    expect((await call("get", "/v1/organizations", invitee.bearer, null)).body).toEqual({
      organizations: [],
    });
    expect((await call("get", "/v1/organization", invitee.bearer, admin.org)).status).toBe(404);

    // 4. Accept.
    const accepted = await call("post", "/v1/invitations/accept", invitee.bearer, null, {
      token: created.token,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ organizationId: admin.org, role: "program_manager" });
    expect((await call("get", "/v1/organization", invitee.bearer, admin.org)).status).toBe(200);
    expect((await call("get", "/v1/members", invitee.bearer, admin.org)).status).toBe(403);
    expect((await call("get", "/v1/organizations", invitee.bearer, null)).body).toEqual({
      organizations: [{ id: admin.org, name: "Flow Organisation", role: "program_manager" }],
    });

    // 5. The Admin sees the invitation as accepted and the person in the member list.
    const list = await call("get", "/v1/invitations", admin.bearer, admin.org);
    expect(
      (list.body as { invitations: { status: string }[] }).invitations.map((i) => i.status),
    ).toEqual(["accepted"]);
    const members = await call("get", "/v1/members", admin.bearer, admin.org);
    expect(
      (members.body as { members: { userId: string }[] }).members.map((m) => m.userId),
    ).toEqual([admin.userId, invitee.userId]);

    // 6. A role change takes effect on the next request.
    const changed = await call("patch", `/v1/members/${invitee.userId}`, admin.bearer, admin.org, {
      role: "finance",
    });
    expect(changed.status).toBe(200);
    const asFinance = await call("get", "/v1/organization", invitee.bearer, admin.org);
    expect((asFinance.body as { role: string }).role).toBe("finance");
    expect((await call("get", "/v1/audit-log", invitee.bearer, admin.org)).status).toBe(403);

    // 7. Removal: the very next request of the removed person is 404 on every organisation route.
    expect(
      (await call("delete", `/v1/members/${invitee.userId}`, admin.bearer, admin.org)).status,
    ).toBe(204);
    for (const [method, path] of [
      ["get", "/v1/organization"],
      ["get", "/v1/members"],
      ["get", "/v1/invitations"],
      ["get", "/v1/audit-log"],
    ] as const) {
      const res = await call(method, path, invitee.bearer, admin.org);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect((res.body as ErrorBody).error.code).toBe("not_found");
    }
    expect(
      (
        await call("post", "/v1/invitations", invitee.bearer, admin.org, {
          email: uniqueEmail("x"),
          role: "viewer",
        })
      ).status,
    ).toBe(404);
    // The person still has an account and a session, but no organisation, and the old link gives them nothing.
    expect((await call("get", "/v1/me", invitee.bearer, null)).status).toBe(200);
    expect((await call("get", "/v1/organizations", invitee.bearer, null)).body).toEqual({
      organizations: [],
    });
    const reopened = await call("post", "/v1/invitations/accept", invitee.bearer, null, {
      token: created.token,
    });
    expect(reopened.status).toBe(404);
    expect((await call("get", "/v1/organization", invitee.bearer, admin.org)).status).toBe(404);

    // 8. The audit log tells the whole story, without an email or a token.
    const log = await call("get", "/v1/audit-log?limit=100", admin.bearer, admin.org);
    expect(log.status).toBe(200);
    const items = (log.body as { items: { action: string }[] }).items;
    expect(items.map((i) => i.action).sort()).toEqual(
      [
        "organization.created",
        "member.added",
        "invitation.created",
        "invitation.accepted",
        "member.added",
        "member.role_changed",
        "member.removed",
      ].sort(),
    );
    for (const secret of secrets) expect(log.text).not.toContain(secret);

    // 9. Nothing sensitive in the server log.
    for (const secret of [...secrets, PASSWORD, ...h.watched]) {
      expect(h.rawLog(), `the log contains ${secret.slice(0, 6)}...`).not.toContain(secret);
    }
  });

  it("sign-up succeeds, acceptance fails because the invitation was revoked in between, and the person signs in and retries with a new one", async () => {
    const admin = await bootstrapAdmin();
    const email = uniqueEmail("retry");
    const first = await invite(admin.bearer, admin.org, email, "viewer");
    const person = await signUpInvited(email, first.token);

    // An Admin revokes it after sign-up and before acceptance.
    expect(
      (await call("post", `/v1/invitations/${first.id}/revoke`, admin.bearer, admin.org)).status,
    ).toBe(200);
    const failed = await call("post", "/v1/invitations/accept", person.bearer, null, {
      token: first.token,
    });
    expect(failed.status).toBe(410);
    expect((failed.body as ErrorBody).error.code).toBe("invitation_revoked");
    expect((await call("get", "/v1/organization", person.bearer, admin.org)).status).toBe(404);

    // The account exists: the person signs in again and tries a new invitation. Sign-up is not needed (or possible).
    const again = await signIn(h, email, PASSWORD);
    expect(again.status).toBe(200);
    const second = await invite(admin.bearer, admin.org, email, "viewer");
    const retried = await call("post", "/v1/invitations/accept", again.bearer, null, {
      token: second.token,
    });
    expect(retried.status).toBe(200);
    expect(retried.body).toEqual({ organizationId: admin.org, role: "viewer" });
    expect((await call("get", "/v1/organization", again.bearer, admin.org)).status).toBe(200);
  });

  it("a person with an invitation for one address cannot sign up with another, and the wrong account cannot accept", async () => {
    const admin = await bootstrapAdmin();
    const invited = uniqueEmail("alice");
    const created = await invite(admin.bearer, admin.org, invited, "viewer");
    const sneaky = await request(h.app)
      .post("/v1/auth/sign-up/email")
      .set("x-invitation-token", created.token)
      .send({ name: "Somebody Else", email: uniqueEmail("mallory"), password: PASSWORD });
    expect(sneaky.status).toBe(400);
    // A person who has an account from another invitation cannot accept this one: 403, nothing consumed.
    const otherAdmin = await bootstrapAdmin();
    const otherEmail = uniqueEmail("bob");
    const other = await invite(otherAdmin.bearer, otherAdmin.org, otherEmail, "viewer");
    const bob = await signUpInvited(otherEmail, other.token);
    const res = await call("post", "/v1/invitations/accept", bob.bearer, null, {
      token: created.token,
    });
    expect(res.status).toBe(403);
    expect((res.body as ErrorBody).error.code).toBe("invitation_email_mismatch");
    expect(
      (await request(h.app).post("/v1/invitations/preview").send({ token: created.token })).status,
    ).toBe(200);
  });
});
