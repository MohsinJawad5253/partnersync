import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "./migrate.js";
import { createFixture, oneShot, type Fixture } from "./test-support/fixture.js";

const FIRST = "0001_roles_and_schemas.sql";
const ALL = [
  FIRST,
  "0002_better_auth_tables.sql",
  "0003_identity_tables.sql",
  "0004_identity_functions.sql",
  "0005_tighten_grants.sql",
  "0006_member_grants.sql",
  "0007_reset_link_grants.sql",
];
const q = pg.escapeIdentifier;

let fx: Fixture;
const tempDirs: string[] = [];

beforeEach(async () => {
  fx = await createFixture();
});
afterEach(async () => {
  await fx.dispose();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function copyOfMigrations(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ps-mig-"));
  tempDirs.push(dir);
  await cp(defaultMigrationsDir(), dir, { recursive: true });
  return dir;
}

async function roleAttributes(role: string) {
  const { rows } = await fx.cluster<Record<string, boolean>>(
    `select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
     from pg_roles where rolname = $1`,
    [role],
  );
  return rows[0];
}

const noPower = {
  rolsuper: false,
  rolbypassrls: false,
  rolcreaterole: false,
  rolcreatedb: false,
  rolreplication: false,
};

async function recordedMigrations(): Promise<string[]> {
  const { rows } = await fx.admin<{ name: string }>(
    "select name from ps_meta.migrations order by name",
  );
  return rows.map((r) => r.name);
}

async function expectSqlState(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

describe("migrations as a non-superuser with CREATEROLE", () => {
  it("creates the roles, schemas and grants on a fresh database", async () => {
    const migrator = await roleAttributes(fx.migrator);
    expect(migrator).toMatchObject({ rolsuper: false, rolcreaterole: true, rolbypassrls: false });

    const result = await fx.migrate();
    expect(result).toEqual({ applied: ALL, skipped: [] });
    expect(await recordedMigrations()).toEqual(ALL);

    const { app, auth, definer } = fx.roles;
    expect(await roleAttributes(app)).toEqual({ ...noPower, rolcanlogin: true });
    expect(await roleAttributes(auth)).toEqual({ ...noPower, rolcanlogin: true });
    expect(await roleAttributes(definer)).toEqual({ ...noPower, rolcanlogin: false });

    const schema = (role: string, name: string) =>
      fx
        .admin<{ ok: boolean }>("select has_schema_privilege($1, $2, 'usage') as ok", [role, name])
        .then((r) => r.rows[0]?.ok);
    expect(await schema(app, "ps_app")).toBe(true);
    expect(await schema(app, "ps_identity")).toBe(true);
    expect(await schema(app, "ps_auth")).toBe(false);
    expect(await schema(auth, "ps_auth")).toBe(true);
    expect(await schema(auth, "ps_app")).toBe(false);
    expect(await schema(definer, "ps_auth")).toBe(true);
    expect(await schema(definer, "ps_app")).toBe(true);
    expect(await schema(definer, "ps_identity")).toBe(true);

    const owners = await fx.admin<{ nspname: string; owner: string }>(
      `select nspname, pg_get_userbyid(nspowner) as owner from pg_namespace
       where nspname in ('ps_auth', 'ps_app', 'ps_identity') order by nspname`,
    );
    expect(owners.rows.map((r) => r.owner)).toEqual([fx.migrator, fx.migrator, fx.migrator]);
  });

  it("gives the migrator the definer role with inherit and set, and nobody else", async () => {
    await fx.migrate();
    await fx.setPasswords();
    const { rows } = await fx.cluster<{ inherit_option: boolean; set_option: boolean }>(
      `select m.inherit_option, m.set_option from pg_auth_members m
       join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
       where r.rolname = $1 and u.rolname = $2`,
      [fx.roles.definer, fx.migrator],
    );
    expect(rows.some((r) => r.inherit_option && r.set_option)).toBe(true);

    const client = new pg.Client({ connectionString: fx.migratorUrl });
    await client.connect();
    try {
      await client.query(`set role ${q(fx.roles.definer)}`);
      const who = await client.query<{ u: string }>("select current_user as u");
      expect(who.rows[0]?.u).toBe(fx.roles.definer);
    } finally {
      await client.end();
    }

    for (const role of [fx.roles.app, fx.roles.auth]) {
      await expectSqlState(oneShot(fx.urlFor(role), `set role ${q(fx.roles.definer)}`), "42501");
    }
  });

  it("on a second run applies nothing and succeeds", async () => {
    await fx.migrate();
    expect(await fx.migrate()).toEqual({ applied: [], skipped: ALL });
    expect(await recordedMigrations()).toEqual(ALL);
  });

  it("fails and names the file when an applied file changed", async () => {
    const dir = await copyOfMigrations();
    await fx.migrate(dir);
    const file = join(dir, FIRST);
    await writeFile(file, `${await readFile(file, "utf8")}\n-- edited\n`);
    await expect(fx.migrate(dir)).rejects.toThrow(`${FIRST}: the file changed`);
  });

  it("fails and names the file when an applied file is missing from disk", async () => {
    const dir = await copyOfMigrations();
    await writeFile(join(dir, "0008_extra.sql"), "select 1;\n");
    expect((await fx.migrate(dir)).applied).toEqual([...ALL, "0008_extra.sql"]);
    await rm(join(dir, "0008_extra.sql"));
    await expect(fx.migrate(dir)).rejects.toThrow(
      "0008_extra.sql: applied earlier but the file is missing",
    );
  });

  it("rolls a failing migration back completely and records nothing", async () => {
    const dir = await copyOfMigrations();
    await writeFile(join(dir, "0008_bad.sql"), "create table ps_app.half (id int); select 1/0;\n");
    await expect(fx.migrate(dir)).rejects.toThrow("0008_bad.sql failed");
    expect(await recordedMigrations()).toEqual(ALL);
    const { rows } = await fx.admin("select 1 from pg_tables where tablename = 'half'");
    expect(rows).toHaveLength(0);
  });

  it("stops when a pre-existing role has BYPASSRLS, names the role, and records nothing", async () => {
    await fx.cluster(`create role ${q(fx.roles.app)} login bypassrls`);
    await expect(fx.migrate()).rejects.toThrow(`role ${fx.roles.app} must not have BYPASSRLS`);
    const meta = await fx.admin<{ n: string }>(
      "select count(*)::text as n from ps_meta.migrations",
    );
    expect(meta.rows[0]?.n).toBe("0");
    // The roles that the failed run would have created were rolled back with it.
    expect(await roleAttributes(fx.roles.definer)).toBeUndefined();
    expect(await roleAttributes(fx.roles.auth)).toBeUndefined();
  });

  it.each([
    ["must not be SUPERUSER", "superuser"],
    ["must not have CREATEROLE", "createrole"],
    ["must not have CREATEDB", "createdb"],
    ["must not have REPLICATION", "replication"],
  ])("stops when a pre-existing role %s", async (message, keyword) => {
    await fx.cluster(`create role ${q(fx.roles.auth)} login ${keyword}`);
    await expect(fx.migrate()).rejects.toThrow(`role ${fx.roles.auth} ${message}`);
  });

  it("stops when the definer role can log in", async () => {
    await fx.cluster(`create role ${q(fx.roles.definer)} login`);
    await expect(fx.migrate()).rejects.toThrow(
      `role ${fx.roles.definer} must not be able to log in`,
    );
  });

  it("says in plain words when the migrator cannot administer an existing definer role", async () => {
    await fx.cluster(`create role ${q(fx.roles.definer)} nologin`);
    const error = await fx.migrate().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain(`cannot administer the existing role ${fx.roles.definer}`);
    expect(error?.message).toContain("WITH ADMIN OPTION");
    expect(await recordedMigrations()).toEqual([]);
  });

  it("passes when the roles already exist with the right attributes (the local development path)", async () => {
    const { app, auth, definer } = fx.roles;
    await fx.cluster(`create role ${q(app)} login nosuperuser nocreatedb nocreaterole nobypassrls`);
    await fx.cluster(
      `create role ${q(auth)} login nosuperuser nocreatedb nocreaterole nobypassrls`,
    );
    await fx.cluster(
      `create role ${q(definer)} nologin nosuperuser nocreatedb nocreaterole nobypassrls`,
    );
    await fx.cluster(
      `grant ${q(definer)} to ${q(fx.migrator)} with admin true, inherit true, set true`,
    );
    expect(await fx.migrate()).toEqual({ applied: ALL, skipped: [] });
    expect(await fx.migrate()).toEqual({ applied: [], skipped: ALL });
    expect(await roleAttributes(app)).toEqual({ ...noPower, rolcanlogin: true });
  });
});
