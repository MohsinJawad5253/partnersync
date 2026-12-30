// Sign-up in invitation mode (the hosted setting, ADR 0004 condition 4): the gate only validates, it fails closed, and a
// refused sign-up leaves nothing behind. Real Better Auth, real database, directly and through the pooler.
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, PASSWORD, signIn, type Harness } from "../test-support/auth-harness.js";
import {
  newToken,
  seedInvitation,
  seedOrg,
} from "../../../../packages/db/src/test-support/identity.js";

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("sign-up with SIGNUP_MODE=invitation, database %s", (_label, pooled) => {
  let h: Harness;
  let org = "";
  let n = 0;
  const email = () => `invited${++n}@example.test`;

  beforeAll(async () => {
    h = await createHarness({ pooled, signupMode: "invitation" });
    org = await seedOrg(h.fx, "Org A", "inviter");
  });
  afterAll(async () => {
    await h?.dispose();
  });

  const signUpWith = (
    address: string,
    headers: Record<string, string> = {},
    extra: object = {},
    query = "",
  ) => {
    const req = request(h.app)
      .post(`/v1/auth/sign-up/email${query}`)
      .set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req.send({ name: "Invited Person", email: address, password: PASSWORD, ...extra });
  };

  const counts = async (address: string) => {
    const users = await h.fx.admin<{ n: number }>(
      'select count(*)::int as n from ps_auth."user" where email = $1',
      [address.toLowerCase()],
    );
    const accounts = await h.fx.admin<{ n: number }>(
      'select count(*)::int as n from ps_auth.account a join ps_auth."user" u on u.id = a."userId" where u.email = $1',
      [address.toLowerCase()],
    );
    return { users: users.rows[0]?.n, accounts: accounts.rows[0]?.n };
  };

  const invitationState = async (id: string) => {
    const { rows } = await h.fx.admin<{ accepted_at: Date | null; revoked_at: Date | null }>(
      "select accepted_at, revoked_at from ps_app.invitations where id = $1",
      [id],
    );
    return rows[0];
  };

  it("a valid invitation for this email lets the person sign up; the invitation is NOT consumed", async () => {
    const address = email();
    const invitation = await seedInvitation(h.fx, org, address, "viewer", "inviter");
    h.watch(invitation.token);
    const res = await signUpWith(address, { "x-invitation-token": invitation.token });
    expect(res.status).toBe(200);
    expect(await counts(address)).toEqual({ users: 1, accounts: 1 });
    expect(await invitationState(invitation.id)).toEqual({ accepted_at: null, revoked_at: null });
    // sign-in needs no invitation: the gate is for creating users only
    expect((await signIn(h, address)).status).toBe(200);
  });

  it("matches the email case-insensitively", async () => {
    const address = email();
    const invitation = await seedInvitation(h.fx, org, address, "viewer", "inviter");
    const shouting = address.toUpperCase();
    const res = await signUpWith(shouting, { "x-invitation-token": invitation.token });
    expect(res.status).toBe(200);
    expect(await counts(address)).toEqual({ users: 1, accounts: 1 });
  });

  describe("refused, with the same generic answer and nothing left in the database", () => {
    interface Arranged {
      headers: Record<string, string>;
      body?: object;
    }
    const refusals: [string, (address: string) => Promise<Arranged>][] = [
      ["no header", async () => ({ headers: {} })],
      ["an empty header", async () => ({ headers: { "x-invitation-token": "" } })],
      ["a wrong token", async () => ({ headers: { "x-invitation-token": newToken() } })],
      ["a very long token", async () => ({ headers: { "x-invitation-token": "a".repeat(5000) } })],
      [
        "an expired invitation",
        async (address) => {
          const i = await seedInvitation(h.fx, org, address, "viewer", "inviter");
          await h.fx.admin(
            "update ps_app.invitations set expires_at = now() - interval '1 second' where id = $1",
            [i.id],
          );
          return { headers: { "x-invitation-token": i.token } };
        },
      ],
      [
        "a revoked invitation",
        async (address) => {
          const i = await seedInvitation(h.fx, org, address, "viewer", "inviter");
          await h.fx.admin("update ps_app.invitations set revoked_at = now() where id = $1", [
            i.id,
          ]);
          return { headers: { "x-invitation-token": i.token } };
        },
      ],
      [
        "a used invitation",
        async (address) => {
          const i = await seedInvitation(h.fx, org, address, "viewer", "inviter");
          await h.fx.admin(
            "update ps_app.invitations set accepted_at = now(), accepted_by_user_id = 'someone' where id = $1",
            [i.id],
          );
          return { headers: { "x-invitation-token": i.token } };
        },
      ],
      [
        "an invitation for another first letter",
        async (address) => {
          const i = await seedInvitation(h.fx, org, `z${address.slice(1)}`, "viewer", "inviter");
          return { headers: { "x-invitation-token": i.token } };
        },
      ],
      [
        "an invitation for another domain",
        async (address) => {
          const i = await seedInvitation(
            h.fx,
            org,
            address.replace("@example.test", "@other.test"),
            "viewer",
            "inviter",
          );
          return { headers: { "x-invitation-token": i.token } };
        },
      ],
      [
        "the token in the body instead of the header",
        async (address) => {
          const i = await seedInvitation(h.fx, org, address, "viewer", "inviter");
          return { headers: {}, body: { invitationToken: i.token, token: i.token } };
        },
      ],
    ];

    it.each(refusals)("%s", async (_name, arrange) => {
      const address = email();
      const arranged = await arrange(address);
      const res = await signUpWith(address, arranged.headers, arranged.body ?? {});
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: "FAILED_TO_CREATE_USER", message: "Failed to create user" });
      expect(res.get("Set-Cookie")).toBeUndefined();
      expect(res.headers["set-auth-token"]).toBeUndefined();
      expect(await counts(address)).toEqual({ users: 0, accounts: 0 });
      const sessions = await h.fx.admin<{ n: number }>(
        'select count(*)::int as n from ps_auth.session s join ps_auth."user" u on u.id = s."userId" where u.email = $1',
        [address],
      );
      expect(sessions.rows[0]?.n).toBe(0);
    });

    it("the token in the query string or in a cookie does not count either", async () => {
      const address = email();
      const i = await seedInvitation(h.fx, org, address, "viewer", "inviter");
      const viaQuery = await signUpWith(
        address,
        {},
        {},
        `?x-invitation-token=${i.token}&invitationToken=${i.token}`,
      );
      const viaCookie = await signUpWith(address, {
        Cookie: `x-invitation-token=${i.token}`,
        Origin: h.config.trustedOrigins[0] ?? "",
      });
      expect(viaQuery.status).toBe(400);
      expect(viaCookie.status).toBe(400);
      expect(await counts(address)).toEqual({ users: 0, accounts: 0 });
    });

    it("a valid token for ANOTHER person's email cannot be used to create an account (masked match)", async () => {
      const inviteeAddress = email();
      const i = await seedInvitation(h.fx, org, inviteeAddress, "viewer", "inviter");
      const other = email().replace(/^invited/, "xnvited");
      const res = await signUpWith(other, { "x-invitation-token": i.token });
      expect(res.status).toBe(400);
      expect(await counts(other)).toEqual({ users: 0, accounts: 0 });
    });
  });

  it("fails closed: when the invitation check itself cannot run, no user is created", async () => {
    const address = email();
    const i = await seedInvitation(h.fx, org, address, "viewer", "inviter");
    await h.fx.admin(
      `revoke execute on function ps_identity.preview_invitation(bytea) from ${h.fx.roles.app}`,
    );
    try {
      const res = await signUpWith(address, { "x-invitation-token": i.token });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(await counts(address)).toEqual({ users: 0, accounts: 0 });
    } finally {
      await h.fx.admin(
        `grant execute on function ps_identity.preview_invitation(bytea) to ${h.fx.roles.app}`,
      );
    }
    // and it works again once the function is executable
    expect((await signUpWith(address, { "x-invitation-token": i.token })).status).toBe(200);
  });

  it("the tokens used above appear nowhere in the log", () => {
    expect(h.watched.length).toBeGreaterThan(0);
    for (const token of h.watched) expect(h.rawLog()).not.toContain(token);
    expect(h.rawLog()).not.toMatch(/x-invitation-token/i);
  });
});
