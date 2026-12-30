// tools/db-dev/local-grants.mjs (P1-03): the local-development grant of create_organization to the app role.
// It runs as a child process against a throwaway database. Needs Docker services.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, oneShot, type Fixture } from "./test-support/fixture.js";
import { seedUser } from "./test-support/identity.js";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../../tools/db-dev/local-grants.mjs", import.meta.url));

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
});

afterAll(async () => {
  await fx?.dispose();
});

async function script(env: Record<string, string>) {
  try {
    const { stdout, stderr } = await run(process.execPath, [SCRIPT], {
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

const canExecute = async () =>
  (
    await fx.admin<{ ok: boolean }>(
      "select has_function_privilege($1, 'ps_identity.create_organization(text, text)', 'EXECUTE') as ok",
      [fx.roles.app],
    )
  ).rows[0]?.ok;

describe("tools/db-dev/local-grants.mjs", () => {
  it("fails with a clear message before the migrations have run", async () => {
    const out = await script({
      LOCAL_ADMIN_DATABASE_URL: fx.adminDbUrl,
      LOCAL_APP_ROLE: fx.roles.app,
    });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain(
      "ps_identity.create_organization(text, text) does not exist: run the migrations first",
    );
  });

  it("grants EXECUTE to the app role, says so, and does nothing the second time", async () => {
    await fx.migrate();
    await fx.setPasswords();
    await seedUser(fx, "user1", "user1@example.test");
    expect(await canExecute()).toBe(false);
    const env = { LOCAL_ADMIN_DATABASE_URL: fx.adminDbUrl, LOCAL_APP_ROLE: fx.roles.app };

    const first = await script(env);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain(
      `granted EXECUTE on ps_identity.create_organization(text, text) to ${fx.roles.app}`,
    );
    expect(await canExecute()).toBe(true);

    const second = await script(env);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("nothing changed");
    expect(await canExecute()).toBe(true);

    // The app role can now create an organisation; PUBLIC and the auth role still cannot.
    const created = await oneShot<{ id: string }>(
      fx.urlFor(fx.roles.app),
      "select ps_identity.create_organization('user1', 'Local Dev Org') as id",
    );
    expect(created.rows[0]?.id).toBeTruthy();
    await expect(
      oneShot(fx.urlFor(fx.roles.auth), "select ps_identity.create_organization('user1', 'x')"),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("grants nothing else", async () => {
    const { rows } = await fx.admin<{ priv: string }>(
      `select a.privilege_type as priv from pg_proc p, aclexplode(p.proacl) a
       where p.proname = 'create_organization' and a.grantee = (select oid from pg_roles where rolname = $1)`,
      [fx.roles.app],
    );
    expect(rows).toEqual([{ priv: "EXECUTE" }]);
    const others = await fx.admin<{ n: number }>(
      `select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'ps_identity' and p.proname <> 'create_organization'
         and not has_function_privilege($1, p.oid, 'EXECUTE')`,
      [fx.roles.app],
    );
    expect(others.rows[0]?.n).toBe(0);
  });

  it("refuses a database that is not on this machine, and a role name that is not plain", async () => {
    const remote = await script({
      LOCAL_ADMIN_DATABASE_URL: "postgres://postgres:x@db.example.test:5432/partnersync",
    });
    expect(remote.code).toBe(2);
    expect(remote.stderr).toContain("must point at this machine");
    const odd = await script({
      LOCAL_ADMIN_DATABASE_URL: fx.adminDbUrl,
      LOCAL_APP_ROLE: 'x"; drop table y; --',
    });
    expect(odd.code).toBe(2);
    expect(odd.stderr).toContain("not a plain role name");
  });

  it("refuses a login that is not a superuser", async () => {
    const out = await script({
      LOCAL_ADMIN_DATABASE_URL: fx.migratorUrl,
      LOCAL_APP_ROLE: fx.roles.app,
    });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("must be a superuser");
  });
});
