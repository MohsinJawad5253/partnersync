// The bootstrap script against a real database, with SIGNUP_MODE=invitation (the hosted setting), and the proof that no
// header, body field or query value over HTTP can open the sign-up gate (ADR 0004 condition 5).
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBootstrap } from "./bootstrap.js";
import { testEnv } from "./test-support/app.js";
import {
  createHarness,
  OTHER_PASSWORD,
  PASSWORD,
  signIn,
  uniqueEmail,
  type Harness,
} from "./test-support/auth-harness.js";

let h: Harness;

beforeAll(async () => {
  h = await createHarness({ signupMode: "invitation" });
});
afterAll(async () => {
  await h?.dispose();
});

interface Run {
  code: number;
  out: string[];
  err: string[];
}

async function bootstrap(fields: {
  email: string;
  password?: string;
  org?: string;
  databaseUrl?: string;
  authDatabaseUrl?: string;
}): Promise<Run> {
  const env: Record<string, string | undefined> = {
    ...testEnv({
      DATABASE_URL: h.config.databaseUrl,
      AUTH_DATABASE_URL: fields.authDatabaseUrl ?? h.config.authDatabaseUrl,
      BETTER_AUTH_SECRET: h.config.authSecret,
      SIGNUP_MODE: "invitation",
    }),
    BOOTSTRAP_ORG_NAME: fields.org ?? "Bootstrap Organisation",
    BOOTSTRAP_ADMIN_EMAIL: fields.email,
    BOOTSTRAP_ADMIN_PASSWORD: fields.password ?? PASSWORD,
    // The migration role: the only role that may execute create_organization on a hosted database.
    BOOTSTRAP_DATABASE_URL: fields.databaseUrl ?? h.fx.migratorUrl,
  };
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBootstrap(env, {
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  });
  return { code, out, err };
}

const userId = async (email: string) =>
  (
    await h.fx.admin<{ id: string }>('select id from ps_auth."user" where email = $1', [
      email.toLowerCase(),
    ])
  ).rows[0]?.id;

describe("bootstrap, with sign-up closed to everyone without an invitation", () => {
  it("creates the user and the organisation, prints only the two ids, and leaves no session behind", async () => {
    const email = uniqueEmail("first.admin");
    const result = await bootstrap({ email });
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toHaveLength(2);
    expect(result.out[0]).toMatch(/^organization_id=[0-9a-f-]{36}$/);
    expect(result.out[1]).toMatch(/^user_id=\S+$/);
    const orgId = result.out[0]?.split("=")[1] ?? "";
    const id = result.out[1]?.split("=")[1] ?? "";
    expect(id).toBe(await userId(email));

    const org = await h.fx.admin<{ name: string; created_by_user_id: string }>(
      "select name, created_by_user_id from ps_app.organizations where id = $1",
      [orgId],
    );
    expect(org.rows).toEqual([{ name: "Bootstrap Organisation", created_by_user_id: id }]);
    const membership = await h.fx.admin<{ role: string }>(
      "select role from ps_app.memberships where organization_id = $1 and user_id = $2",
      [orgId, id],
    );
    expect(membership.rows).toEqual([{ role: "admin" }]);
    const audit = await h.fx.admin<{ action: string }>(
      "select action from ps_app.audit_log where organization_id = $1 order by created_at, action",
      [orgId],
    );
    expect(audit.rows.map((r) => r.action).sort()).toEqual([
      "member.added",
      "organization.created",
    ]);
    const sessions = await h.fx.admin<{ n: number }>(
      'select count(*)::int as n from ps_auth.session where "userId" = $1',
      [id],
    );
    expect(sessions.rows[0]?.n).toBe(0);

    // the Admin can sign in with the password, over HTTP, while sign-up is still closed
    const signedIn = await signIn(h, email, PASSWORD);
    expect(signedIn.status).toBe(200);

    // nothing sensitive in the output or in either log
    const everything = [...result.out, ...result.err].join("\n");
    for (const secret of [email, email.split("@")[0] ?? "", PASSWORD]) {
      expect(everything).not.toContain(secret);
      expect(h.rawLog()).not.toContain(secret);
    }
  });

  it("an existing user keeps their password: it is neither reset nor even compared; a second organisation is created", async () => {
    const email = uniqueEmail("returning");
    const first = await bootstrap({ email });
    expect(first.code).toBe(0);
    const id = await userId(email);
    const before = await h.fx.admin<{ password: string }>(
      'select password from ps_auth.account where "userId" = $1',
      [id],
    );

    const second = await bootstrap({
      email: email.toUpperCase(),
      password: OTHER_PASSWORD,
      org: "Second Organisation",
    });
    expect(second.code).toBe(0);
    expect(second.out[1]).toBe(`user_id=${id}`);
    expect(second.out[0]).not.toBe(first.out[0]);

    const after = await h.fx.admin<{ password: string }>(
      'select password from ps_auth.account where "userId" = $1',
      [id],
    );
    expect(after.rows).toEqual(before.rows);
    expect((await signIn(h, email, PASSWORD)).status).toBe(200);
    expect((await signIn(h, email, OTHER_PASSWORD)).status).toBe(401);
    const users = await h.fx.admin<{ n: number }>(
      'select count(*)::int as n from ps_auth."user" where email = $1',
      [email],
    );
    expect(users.rows[0]?.n).toBe(1);
    expect([...second.out, ...second.err].join("\n")).not.toContain(OTHER_PASSWORD);
  });

  it("a role that may not execute create_organization fails after the user step, names the SQLSTATE only, and a rerun works", async () => {
    const email = uniqueEmail("retry");
    const appRoleUrl = h.fx.urlFor(h.fx.roles.app); // the hosted app role has no EXECUTE on create_organization
    const failed = await bootstrap({ email, databaseUrl: appRoleUrl });
    expect(failed.code).toBe(1);
    expect(failed.out).toEqual([]);
    expect(failed.err.join("\n")).toBe("bootstrap failed (organization) (SQLSTATE 42501)");
    const id = await userId(email);
    expect(id).toBeDefined(); // the user exists; nothing else was written
    const orgs = await h.fx.admin<{ n: number }>(
      "select count(*)::int as n from ps_app.organizations where created_by_user_id = $1",
      [id],
    );
    expect(orgs.rows[0]?.n).toBe(0);

    const retry = await bootstrap({ email });
    expect(retry.code).toBe(0);
    expect(retry.out[1]).toBe(`user_id=${id}`);
  });

  it("a database that cannot be reached fails by stage, and the output holds no URL, host or password", async () => {
    const bad = h.fx.urlFor(h.fx.roles.auth, { password: "wrong-password-xyz" });
    const result = await bootstrap({ email: uniqueEmail("nodb"), authDatabaseUrl: bad });
    expect(result.code).toBe(1);
    const text = [...result.out, ...result.err].join("\n");
    expect(text).toMatch(/^bootstrap failed \(user\)/);
    expect(text).not.toContain("wrong-password-xyz");
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain(PASSWORD);
  });
});

describe("over HTTP nothing opens the sign-up gate (ADR 0004 condition 5)", () => {
  const attempts: [string, Record<string, string>, Record<string, unknown>, string][] = [
    ["x-bootstrap header", { "x-bootstrap": "1" }, {}, ""],
    ["bootstrap header", { bootstrap: "true" }, {}, ""],
    ["x-internal header", { "x-internal": "1", "x-internal-request": "true" }, {}, ""],
    [
      "the marker name as a header",
      { "partnersync.bootstrap": "1", "x-partnersync-bootstrap": "1" },
      {},
      "",
    ],
    [
      "bootstrap-scope headers",
      { "x-bootstrap-scope": "true", "x-in-bootstrap-scope": "true" },
      {},
      "",
    ],
    ["invitation header carrying 'bootstrap'", { "x-invitation-token": "bootstrap" }, {}, ""],
    [
      "body fields",
      {},
      {
        bootstrap: true,
        internal: true,
        __bootstrap: true,
        inBootstrapScope: true,
        marker: "partnersync.bootstrap",
      },
      "",
    ],
    ["body field with the Symbol description", {}, { "Symbol(partnersync.bootstrap)": true }, ""],
    ["query values", {}, {}, "?bootstrap=1&internal=1&marker=partnersync.bootstrap&x-bootstrap=1"],
    [
      "loopback and proxy headers",
      {
        "x-forwarded-for": "127.0.0.1",
        "x-real-ip": "127.0.0.1",
        forwarded: "for=127.0.0.1",
        host: "localhost",
      },
      {},
      "",
    ],
    ["a local-looking user agent", { "user-agent": "partnersync-bootstrap/1.0" }, {}, ""],
  ];

  it.each(attempts)("%s", async (_label, headers, body, query) => {
    const email = uniqueEmail("gate");
    const req = request(h.app)
      .post(`/v1/auth/sign-up/email${query}`)
      .set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    const res = await req.send({ name: "Intruder", email, password: PASSWORD, ...body });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: "FAILED_TO_CREATE_USER", message: "Failed to create user" });
    expect(await userId(email)).toBeUndefined();
  });

  it("while bootstrap runs in the same process, simultaneous HTTP sign-ups are still refused", async () => {
    const emails = Array.from({ length: 6 }, () => uniqueEmail("race"));
    const running = bootstrap({ email: uniqueEmail("admin-race") });
    const responses = await Promise.all(
      emails.map((email) =>
        request(h.app)
          .post("/v1/auth/sign-up/email")
          .set("Content-Type", "application/json")
          .send({ name: "Intruder", email, password: PASSWORD }),
      ),
    );
    expect(responses.map((r) => r.status)).toEqual(emails.map(() => 400));
    for (const email of emails) expect(await userId(email)).toBeUndefined();
    expect((await running).code).toBe(0);
  });
});
