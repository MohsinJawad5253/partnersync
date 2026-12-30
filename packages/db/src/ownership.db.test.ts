import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "./migrate.js";
import { createFixture, oneShot, type Fixture } from "./test-support/fixture.js";

const q = pg.escapeIdentifier;

// The pattern every SECURITY DEFINER function migration follows (ADR 0009, ADR 0024): the definer gets CREATE for
// the length of the migration transaction only, takes ownership, and gives CREATE back.
const PROBE = `
grant create on schema ps_identity to {{definer_role}};
create function ps_identity.ownership_probe()
  returns text language sql security definer set search_path = pg_catalog, pg_temp
  as $$ select current_user::text $$;
alter function ps_identity.ownership_probe() owner to {{definer_role}};
revoke create on schema ps_identity from {{definer_role}};
revoke all on function ps_identity.ownership_probe() from public;
grant execute on function ps_identity.ownership_probe() to {{app_role}};
`;

let fx: Fixture;
let dir: string;
let other: string;

beforeAll(async () => {
  fx = await createFixture();
  dir = await mkdtemp(join(tmpdir(), "ps-own-"));
  await cp(defaultMigrationsDir(), dir, { recursive: true });
  await writeFile(join(dir, "0005_ownership_probe.sql"), PROBE);
  await fx.migrate(dir);
  await fx.setPasswords();
  // A fourth role with no grants of its own. It may enter the schema, so only the function revoke stops it.
  other = `${fx.prefix}_other`;
  await fx.cluster(`create role ${q(other)} login password 'login-dev-only'`);
  await fx.admin(`grant usage on schema ps_identity to ${q(other)}`);
});

afterAll(async () => {
  await fx?.dispose();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("function ownership by the definer role", () => {
  it("makes the definer the owner, with a fixed search_path", async () => {
    const { rows } = await fx.admin<{ owner: string; secdef: boolean; config: string[] }>(
      `select pg_get_userbyid(proowner) as owner, prosecdef as secdef, proconfig as config
       from pg_proc where proname = 'ownership_probe'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.owner).toBe(fx.roles.definer);
    expect(rows[0]?.secdef).toBe(true);
    expect(rows[0]?.config).toContain("search_path=pg_catalog, pg_temp");
  });

  it("leaves the definer with no CREATE on any schema", async () => {
    const { rows } = await fx.admin<{ nspname: string }>(
      `select nspname from pg_namespace
       where has_schema_privilege($1, oid, 'create') and nspname not like 'pg\\_%temp\\_%' escape '\\'`,
      [fx.roles.definer],
    );
    expect(rows).toEqual([]);
  });

  it("lets the app role execute it, and the call runs as the definer", async () => {
    const { rows } = await oneShot<{ who: string; me: string }>(
      fx.urlFor(fx.roles.app),
      "select ps_identity.ownership_probe() as who, current_user as me",
    );
    expect(rows[0]).toEqual({ who: fx.roles.definer, me: fx.roles.app });
  });

  it("does not let PUBLIC execute it", async () => {
    await expect(
      oneShot(fx.urlFor(other), "select ps_identity.ownership_probe()"),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await fx.admin<{ n: number }>(
      `select count(*)::int as n from pg_proc p, aclexplode(p.proacl) a
       where p.proname = 'ownership_probe' and a.grantee = 0`,
    );
    expect(rows[0]?.n).toBe(0);
  });

  it("does not let the auth role execute it either", async () => {
    await expect(
      oneShot(fx.urlFor(fx.roles.auth), "select ps_identity.ownership_probe()"),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
