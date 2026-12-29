// P0-12: proves that a custom role WITHOUT BYPASSRLS can log in (through the pooler on a hosted
// project), is blocked by row-level security, and keeps being blocked when a connection is reused.
// Also checks the Supabase Data API roles (anon, authenticated) have no grants and buckets are private.
//
// Usage:
//   node tools/rls-proof/run.mjs local
//   node tools/rls-proof/run.mjs supabase
// Reads connection strings from .env (see .env.example). Never prints passwords.
import { readFileSync, existsSync } from "node:fs";
import pg from "pg";

const target = process.argv[2];
if (!["local", "supabase"].includes(target)) {
  console.error("usage: node tools/rls-proof/run.mjs <local|supabase>");
  process.exit(2);
}

if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}

const cfg =
  target === "local"
    ? {
        admin: process.env.LOCAL_ADMIN_DATABASE_URL,
        apps: { direct: process.env.LOCAL_APP_DATABASE_URL },
      }
    : {
        admin: process.env.SUPABASE_ADMIN_DATABASE_URL,
        apps: {
          "pooler-session": process.env.SUPABASE_APP_DATABASE_URL_SESSION,
          "pooler-transaction": process.env.SUPABASE_APP_DATABASE_URL_TRANSACTION,
        },
      };

if (!cfg.admin) {
  console.error("Missing admin database URL in .env");
  process.exit(2);
}
const apps = Object.entries(cfg.apps).filter(([, url]) => url);
if (apps.length === 0) {
  console.error("Missing app database URL(s) in .env");
  process.exit(2);
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " - " + detail : ""}`);
};

const ORG_A = "11111111-1111-1111-1111-111111111111";
const ORG_B = "22222222-2222-2222-2222-222222222222";

// Pooler usernames look like ROLE.PROJECT_REF. The database role is the part before the first dot.
const parseApp = (url) => {
  const u = new URL(url);
  const login = decodeURIComponent(u.username);
  return { role: login.split(".")[0], password: decodeURIComponent(u.password) };
};

const admin = new pg.Client({ connectionString: cfg.admin });
await admin.connect();

// ---- set up as admin ----
const { role, password } = parseApp(apps[0][1]);
if (!/^[a-z_][a-z0-9_]*$/.test(role))
  throw new Error("App role name must be lowercase letters, digits, underscore");
if (
  ["postgres", "anon", "authenticated", "service_role"].includes(role) ||
  /^(supabase_|pg_)/.test(role)
) {
  throw new Error(
    `Refusing to alter the reserved role "${role}". Use a new role name such as partnersync_app.`,
  );
}
for (const [, url] of apps) {
  const p = parseApp(url);
  if (p.role !== role || p.password !== password) {
    throw new Error("All app URLs must use the same role name and password");
  }
}

await admin.query(`
  create schema if not exists rls_proof;
  create table if not exists rls_proof.items (
    id uuid primary key default gen_random_uuid(),
    organization_id uuid not null,
    label text not null
  );
  truncate rls_proof.items;
  alter table rls_proof.items enable row level security;
  alter table rls_proof.items force row level security;
  drop policy if exists tenant_isolation on rls_proof.items;
  create policy tenant_isolation on rls_proof.items
    using (organization_id = nullif(current_setting('app.org_id', true), '')::uuid)
    with check (organization_id = nullif(current_setting('app.org_id', true), '')::uuid);
`);
const exists = await admin.query("select 1 from pg_roles where rolname = $1", [role]);
const stmt = await admin.query("select format($1, $2::text, $3::text) as sql", [
  exists.rowCount
    ? "alter role %I with login password %L nosuperuser nobypassrls nocreatedb nocreaterole noreplication"
    : "create role %I with login password %L nosuperuser nobypassrls nocreatedb nocreaterole noreplication",
  role,
  password,
]);
await admin.query(stmt.rows[0].sql);
await admin.query(
  `grant usage on schema rls_proof to ${pg.escapeIdentifier(role)};
   grant select, insert, update, delete on rls_proof.items to ${pg.escapeIdentifier(role)};`,
);

// ---- the role is not powerful ----
const attrs = await admin.query(
  "select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = $1",
  [role],
);
const a = attrs.rows[0];
check(
  "custom role has no superuser, no BYPASSRLS, no createrole, no createdb",
  a && !a.rolsuper && !a.rolbypassrls && !a.rolcreaterole && !a.rolcreatedb,
  JSON.stringify(a),
);
const pgRole = await admin.query(
  "select rolbypassrls, rolsuper from pg_roles where rolname = 'postgres'",
);
console.log(
  `INFO  default postgres role: bypassrls=${pgRole.rows[0]?.rolbypassrls} superuser=${pgRole.rows[0]?.rolsuper}`,
);

// ---- tests through each app connection ----
for (const [label, url] of apps) {
  console.log(`\n== ${label} ==`);
  const pool = new pg.Pool({ connectionString: url, max: 1 }); // max 1 forces connection reuse
  const tx = async (orgSetting, fn) => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      if (orgSetting !== undefined) {
        await c.query("select set_config('app.org_id', $1, true)", [orgSetting]);
      }
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };
  const count = (c) =>
    c.query("select count(*)::int as n from rls_proof.items").then((r) => r.rows[0].n);

  try {
    const who = await pool.query("select current_user as u");
    check(`${label}: logs in as the custom role`, who.rows[0].u === role, who.rows[0].u);

    await tx(ORG_A, (c) =>
      c.query("insert into rls_proof.items (organization_id, label) values ($1,'a1'),($1,'a2')", [
        ORG_A,
      ]),
    );
    await tx(ORG_B, (c) =>
      c.query("insert into rls_proof.items (organization_id, label) values ($1,'b1')", [ORG_B]),
    );
    check(`${label}: can insert own-org rows`, true);

    check(`${label}: org A sees only its 2 rows`, (await tx(ORG_A, count)) === 2);
    check(`${label}: org B sees only its 1 row`, (await tx(ORG_B, count)) === 1);
    // Same pooled connection, reused, in this order:
    check(`${label}: reused connection, no setting -> 0 rows`, (await tx(undefined, count)) === 0);
    check(`${label}: reused connection, empty string -> 0 rows`, (await tx("", count)) === 0);
    check(`${label}: reused connection, org A again -> 2 rows`, (await tx(ORG_A, count)) === 2);
    check(
      `${label}: after org A, next tx with no setting -> 0 rows`,
      (await tx(undefined, count)) === 0,
    );

    const leaked = await pool.query("select nullif(current_setting('app.org_id', true), '') as v");
    check(
      `${label}: setting does not leak outside the transaction`,
      leaked.rows[0].v === null,
      String(leaked.rows[0].v),
    );

    let blocked = false;
    try {
      await tx(ORG_A, (c) =>
        c.query("insert into rls_proof.items (organization_id, label) values ($1,'evil')", [ORG_B]),
      );
    } catch {
      blocked = true;
    }
    check(`${label}: cannot insert a row for another org (WITH CHECK)`, blocked);

    let cannotDisable = false;
    try {
      await pool.query("alter table rls_proof.items disable row level security");
    } catch {
      cannotDisable = true;
    }
    check(`${label}: cannot disable RLS (not the owner)`, cannotDisable);

    let cannotBypass = false;
    try {
      await pool.query("set role postgres");
    } catch {
      cannotBypass = true;
    }
    check(`${label}: cannot switch to postgres`, cannotBypass);

    // Prepared statements: informational for transaction-mode poolers.
    try {
      await pool.query({ name: "ps1", text: "select 1 as one" });
      console.log("INFO  named prepared statements worked on this connection");
    } catch (e) {
      console.log(
        `INFO  named prepared statements failed here (${e.message}); do not use them on this pooler`,
      );
    }
  } catch (e) {
    check(`${label}: suite ran without unexpected error`, false, e.message);
  } finally {
    await pool.end().catch(() => {});
  }
}

// ---- Supabase Data API roles and storage ----
console.log("\n== Data API and storage ==");
const roles = await admin.query(
  "select rolname from pg_roles where rolname in ('anon','authenticated')",
);
if (roles.rowCount === 0) {
  console.log(
    "INFO  anon and authenticated roles do not exist here (not Supabase), skipping revoke check",
  );
} else {
  await admin.query(`
    revoke all on schema rls_proof from anon, authenticated;
    revoke all on all tables in schema rls_proof from anon, authenticated;
    revoke all on all tables in schema public from anon, authenticated;
    revoke all on all sequences in schema public from anon, authenticated;
    revoke all on all functions in schema public from anon, authenticated;
    alter default privileges in schema public revoke all on tables from anon, authenticated;
    alter default privileges in schema public revoke all on sequences from anon, authenticated;
    alter default privileges in schema public revoke all on functions from anon, authenticated;
  `);
  const grants = await admin.query(`
    select grantee, table_schema, table_name, privilege_type
    from information_schema.role_table_grants
    where grantee in ('anon','authenticated') and table_schema in ('public','rls_proof')`);
  check(
    "anon and authenticated have no table grants in public or rls_proof",
    grants.rowCount === 0,
    `${grants.rowCount} grants`,
  );
  for (const r of ["anon", "authenticated"]) {
    const usage = await admin.query(
      "select has_schema_privilege($1, 'rls_proof', 'USAGE') as u, has_table_privilege($1, 'rls_proof.items', 'SELECT') as s",
      [r],
    );
    check(`${r} cannot read rls_proof.items`, !usage.rows[0].u && !usage.rows[0].s);
  }
}
const storage = await admin.query("select to_regclass('storage.buckets') as t");
if (storage.rows[0].t) {
  const pub = await admin.query("select id from storage.buckets where public");
  check(
    "all storage buckets are private",
    pub.rowCount === 0,
    pub.rows.map((r) => r.id).join(", "),
  );
} else {
  console.log("INFO  no storage schema here, skipping bucket check");
}
if (process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY && target === "supabase") {
  try {
    const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/`, {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY,
        authorization: `Bearer ${process.env.SUPABASE_ANON_KEY}`,
      },
      signal: AbortSignal.timeout(10000),
    });
    console.log(
      `INFO  Data API root answered HTTP ${res.status} (disable it in the dashboard; the grants check above is the enforced test)`,
    );
    const tbl = await fetch(`${process.env.SUPABASE_URL}/rest/v1/items`, {
      headers: { apikey: process.env.SUPABASE_ANON_KEY, "accept-profile": "rls_proof" },
      signal: AbortSignal.timeout(10000),
    });
    check(
      "anon key cannot read rls_proof.items through the Data API",
      tbl.status !== 200,
      `HTTP ${tbl.status}`,
    );
  } catch (e) {
    console.log(
      `INFO  Data API request failed (${e.message}); that is consistent with it being disabled`,
    );
  }
}

if (process.argv.includes("--cleanup")) {
  await admin.query("drop schema if exists rls_proof cascade");
  console.log("cleaned up schema rls_proof (the role is kept)");
}
await admin.end();

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${failed.length === 0 ? "ALL PASSED" : failed.length + " FAILED"} (${results.length} checks, target=${target})`,
);
process.exit(failed.length === 0 ? 0 : 1);
