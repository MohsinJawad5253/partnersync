// The CI introspection checks (ADR 0024): they pass on a freshly migrated database and, as important, they can fail.
// Each negative case builds the problem in a scratch (throwaway) database and removes it again. Needs Docker services.
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  checkFunctionInventory,
  checkRlsInventory,
  loadAllowlist,
  type RlsAllowlist,
} from "./inventory.js";
import { createFixture, type Fixture } from "./test-support/fixture.js";

let fx: Fixture;
let client: pg.Client;
let allowlist: RlsAllowlist;
const cleanups: string[] = [];
const q = pg.escapeIdentifier;

beforeAll(async () => {
  fx = await createFixture();
  await fx.migrate();
  client = new pg.Client({ connectionString: fx.adminDbUrl });
  await client.connect();
  allowlist = await loadAllowlist();
});

afterEach(async () => {
  for (const sql of cleanups.splice(0).reverse()) await client.query(sql);
});

afterAll(async () => {
  await client?.end();
  await fx?.dispose();
});

/** Runs setup SQL and remembers the SQL that undoes it, even when an assertion fails afterwards. */
async function arrange(setup: string, undo: string): Promise<void> {
  cleanups.push(undo);
  await client.query(setup);
}

const rls = () => checkRlsInventory(client, allowlist);
const functions = (options: { appRole?: boolean } = {}) =>
  checkFunctionInventory(client, {
    definerRole: fx.roles.definer,
    ...(options.appRole === false ? {} : { appRole: fx.roles.app }),
  });

describe("on a freshly migrated database", () => {
  it("finds no problem with row-level security or functions", async () => {
    expect(await rls()).toEqual([]);
    expect(await functions()).toEqual([]);
  });

  it("covers the five identity tables, the four Better Auth tables and the migration table", async () => {
    const { rows } = await client.query<{ fq: string }>(
      `select n.nspname || '.' || c.relname as fq from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind = 'r' and n.nspname like 'ps\\_%' order by 1`,
    );
    const tables = rows.map((r) => r.fq);
    expect(tables).toEqual(
      [
        ...["audit_log", "invitations", "memberships", "organizations", "reset_links"].map(
          (t) => `ps_app.${t}`,
        ),
        ...["account", "session", "user", "verification"].map((t) => `ps_auth.${t}`),
        "ps_meta.migrations",
      ].sort(),
    );
    const listed = [
      ...allowlist.exempt.map((e) => e.table),
      ...allowlist.tenantRoot.map((e) => e.table),
    ];
    expect(listed.sort()).toEqual(
      [
        "ps_auth.user",
        "ps_auth.session",
        "ps_auth.account",
        "ps_auth.verification",
        "ps_meta.migrations",
        "ps_app.organizations",
      ].sort(),
    );
  });
});

describe("checkRlsInventory fails when", () => {
  it("a table has neither organization_id nor RLS nor a policy", async () => {
    await arrange("create table ps_app.rogue (id int)", "drop table ps_app.rogue");
    const problems = await rls();
    expect(problems).toEqual([
      expect.stringContaining("ps_app.rogue: has no organization_id column"),
      "ps_app.rogue: row-level security is not enabled",
      expect.stringContaining("ps_app.rogue: row-level security is not forced"),
      "ps_app.rogue: has no row-level security policy",
    ]);
  });

  it("a table has organization_id but row security is enabled and not forced", async () => {
    await arrange(
      `create table ps_app.half (organization_id uuid not null);
       alter table ps_app.half enable row level security;
       create policy half_p on ps_app.half using (true)`,
      "drop table ps_app.half",
    );
    expect(await rls()).toEqual([
      expect.stringContaining("ps_app.half: row-level security is not forced"),
    ]);
  });

  it("a table has organization_id and forced row security but no policy", async () => {
    await arrange(
      `create table ps_app.nopolicy (organization_id uuid not null);
       alter table ps_app.nopolicy enable row level security;
       alter table ps_app.nopolicy force row level security`,
      "drop table ps_app.nopolicy",
    );
    expect(await rls()).toEqual(["ps_app.nopolicy: has no row-level security policy"]);
  });

  it("a table in another schema (public, or a new one) is not covered", async () => {
    await arrange(
      "create table public.stray (id int); create schema scratch; create table scratch.stray2 (organization_id uuid)",
      "drop table public.stray; drop schema scratch cascade",
    );
    const problems = await rls();
    expect(problems.filter((p) => p.startsWith("public.stray:"))).not.toHaveLength(0);
    expect(problems.filter((p) => p.startsWith("scratch.stray2:"))).toEqual([
      "scratch.stray2: row-level security is not enabled",
      expect.stringContaining("scratch.stray2: row-level security is not forced"),
      "scratch.stray2: has no row-level security policy",
    ]);
  });

  it("the allowlist names a table that does not exist", async () => {
    const withGhost: RlsAllowlist = {
      ...allowlist,
      exempt: [...allowlist.exempt, { table: "ps_auth.ghost", reason: "does not exist at all" }],
    };
    expect(await checkRlsInventory(client, withGhost)).toEqual([
      "ps_auth.ghost: listed in rls-allowlist.json but does not exist",
    ]);
    const ghostRoot: RlsAllowlist = {
      ...allowlist,
      tenantRoot: [...allowlist.tenantRoot, { table: "ps_app.ghost_root", key: "id" }],
    };
    expect(await checkRlsInventory(client, ghostRoot)).toEqual([
      "ps_app.ghost_root: listed in rls-allowlist.json but does not exist",
    ]);
  });

  it("the tenant root key column does not exist, or a real table is dropped from the allowlist", async () => {
    const badKey: RlsAllowlist = {
      ...allowlist,
      tenantRoot: [{ table: "ps_app.organizations", key: "nope" }],
    };
    expect(await checkRlsInventory(client, badKey)).toEqual([
      'ps_app.organizations: tenant root key column "nope" does not exist',
    ]);
    const withoutUser: RlsAllowlist = {
      ...allowlist,
      exempt: allowlist.exempt.filter((e) => e.table !== "ps_auth.user"),
    };
    expect(await checkRlsInventory(client, withoutUser)).toEqual([
      expect.stringContaining("ps_auth.user: has no organization_id column"),
      "ps_auth.user: row-level security is not enabled",
      expect.stringContaining("ps_auth.user: row-level security is not forced"),
      "ps_auth.user: has no row-level security policy",
    ]);
  });

  it("row security is switched off or unforced on a real table", async () => {
    await arrange(
      "alter table ps_app.memberships no force row level security",
      "alter table ps_app.memberships force row level security",
    );
    expect(await rls()).toEqual([
      expect.stringContaining("ps_app.memberships: row-level security is not forced"),
    ]);
  });
});

describe("checkFunctionInventory fails when", () => {
  const owned = (name: string, extra = "") =>
    `create function ps_identity.${name}() returns int language sql security definer ${extra} as 'select 1';
     alter function ps_identity.${name}() owner to ${q(fx.roles.definer)}`;

  it("a function has no fixed search_path", async () => {
    await arrange(
      `grant create on schema ps_identity to ${q(fx.roles.definer)};
       ${owned("no_path")};
       revoke create on schema ps_identity from ${q(fx.roles.definer)};
       revoke all on function ps_identity.no_path() from public`,
      "drop function ps_identity.no_path()",
    );
    expect(await functions()).toEqual([
      'ps_identity.no_path(): no fixed search_path (expected "search_path=pg_catalog, pg_temp")',
    ]);
  });

  it("a function has a different search_path", async () => {
    await arrange(
      `grant create on schema ps_identity to ${q(fx.roles.definer)};
       ${owned("wide_path", "set search_path = public, pg_catalog")};
       revoke create on schema ps_identity from ${q(fx.roles.definer)};
       revoke all on function ps_identity.wide_path() from public`,
      "drop function ps_identity.wide_path()",
    );
    expect(await functions()).toEqual([
      expect.stringContaining("ps_identity.wide_path(): no fixed search_path"),
    ]);
  });

  it("a function is executable by PUBLIC (an untouched default ACL counts)", async () => {
    await arrange(
      `grant create on schema ps_identity to ${q(fx.roles.definer)};
       ${owned("open_door", "set search_path = pg_catalog, pg_temp")};
       revoke create on schema ps_identity from ${q(fx.roles.definer)}`,
      "drop function ps_identity.open_door()",
    );
    expect(await functions()).toEqual(["ps_identity.open_door(): executable by PUBLIC"]);
    // Revoking it from PUBLIC clears the problem; granting to PUBLIC explicitly brings it back.
    await client.query("revoke all on function ps_identity.open_door() from public");
    expect(await functions()).toEqual([]);
    await client.query("grant execute on function ps_identity.open_door() to public");
    expect(await functions()).toEqual(["ps_identity.open_door(): executable by PUBLIC"]);
  });

  it("a function is not SECURITY DEFINER or not owned by the definer role", async () => {
    await arrange(
      `create function ps_identity.plain() returns int language sql set search_path = pg_catalog, pg_temp as 'select 1';
       revoke all on function ps_identity.plain() from public`,
      "drop function ps_identity.plain()",
    );
    expect(await functions()).toEqual([
      "ps_identity.plain(): is not SECURITY DEFINER",
      expect.stringMatching(
        new RegExp(`^ps_identity\\.plain\\(\\): owned by \\w+, not ${fx.roles.definer}$`),
      ),
    ]);
  });

  it("a SECURITY DEFINER function sits outside ps_identity in a product schema", async () => {
    await arrange(
      `create function ps_app.sneaky() returns int language sql security definer set search_path = pg_catalog, pg_temp as 'select 1';
       revoke all on function ps_app.sneaky() from public`,
      "drop function ps_app.sneaky()",
    );
    expect(await functions()).toEqual([
      "ps_app.sneaky(): SECURITY DEFINER function outside schema ps_identity",
    ]);
  });

  it("the definer role can log in, bypasses RLS, or holds CREATE on a schema", async () => {
    const definer = q(fx.roles.definer);
    await arrange(`alter role ${definer} login`, `alter role ${definer} nologin`);
    expect(await functions()).toEqual([`role ${fx.roles.definer}: can log in`]);
    await arrange(`alter role ${definer} bypassrls`, `alter role ${definer} nobypassrls`);
    expect(await functions()).toEqual([
      `role ${fx.roles.definer}: can log in`,
      `role ${fx.roles.definer}: has BYPASSRLS`,
    ]);
    await arrange(
      `grant create on schema ps_app to ${definer}`,
      `revoke create on schema ps_app from ${definer}`,
    );
    expect(await functions()).toContain(`role ${fx.roles.definer}: has CREATE on schema ps_app`);
  });

  it("the definer role gets a table-level privilege in ps_auth (a column privilege alone is fine)", async () => {
    const definer = q(fx.roles.definer);
    await arrange(
      `grant select (image) on ps_auth."user" to ${definer}`,
      `revoke select (image) on ps_auth."user" from ${definer}`,
    );
    expect(await functions()).toEqual([]);
    await arrange(
      `grant select on ps_auth.session to ${definer}`,
      `revoke select on ps_auth.session from ${definer}`,
    );
    expect(await functions()).toEqual([
      `role ${fx.roles.definer}: has a table-level privilege on ps_auth.session`,
    ]);
  });

  it("the app role gets any privilege on ps_auth: schema, table or even one column", async () => {
    const app = q(fx.roles.app);
    await arrange(
      `grant usage on schema ps_auth to ${app}`,
      `revoke usage on schema ps_auth from ${app}`,
    );
    expect(await functions()).toEqual([`role ${fx.roles.app}: has a privilege on schema ps_auth`]);
    await arrange(
      `grant select (id) on ps_auth.session to ${app}`,
      `revoke select (id) on ps_auth.session from ${app}`,
    );
    expect(await functions()).toEqual([
      `role ${fx.roles.app}: has a privilege on schema ps_auth`,
      `role ${fx.roles.app}: has a privilege on ps_auth.session`,
    ]);
  });

  it("the definer role does not exist", async () => {
    expect(await checkFunctionInventory(client, { definerRole: "no_such_definer" })).toEqual(
      expect.arrayContaining(["role no_such_definer: does not exist"]),
    );
  });
});
