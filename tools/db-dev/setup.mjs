// Local and CI database setup (P1-02). Idempotent. Needs a superuser URL in LOCAL_ADMIN_DATABASE_URL and refuses
// anything that is not on this machine. It creates what the migrations assume exists but must not create:
//   - the migration role (LOGIN, CREATEROLE, not a superuser), like Supabase's `postgres` role;
//   - the product roles with their development passwords (the migrations create roles without passwords);
//   - the login PgBouncer uses to look up passwords, and its one function.
// All passwords below are throwaway development values. Nothing here ever runs against a hosted database.
// Usage: LOCAL_ADMIN_DATABASE_URL=postgres://... node tools/db-dev/setup.mjs
import pg from "pg";

const adminUrl =
  process.env.LOCAL_ADMIN_DATABASE_URL ??
  "postgres://postgres:postgres-dev-only@127.0.0.1:54322/partnersync";

const host = new URL(adminUrl).hostname;
if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
  console.error("Refusing: LOCAL_ADMIN_DATABASE_URL must point at this machine");
  process.exit(2);
}

const ident = (s) => pg.escapeIdentifier(s);
const lit = (s) => pg.escapeLiteral(s);

const noPower = "nosuperuser nocreatedb nocreaterole nobypassrls noreplication";
const PASSWORDS = {
  partnersync_migrator: "migrator-dev-only",
  partnersync_app: "app-dev-only",
  partnersync_auth: "auth-dev-only",
  pgbouncer_auth: "pgb-auth-dev-only",
};

const client = new pg.Client({ connectionString: adminUrl });
const say = (msg) => console.log(msg);

async function roleExists(name) {
  const r = await client.query("select 1 from pg_roles where rolname = $1", [name]);
  return r.rowCount > 0;
}

async function ensureRole(name, attrs, password) {
  const existed = await roleExists(name);
  const pw = password ? `password ${lit(password)}` : "";
  await client.query(`${existed ? "alter" : "create"} role ${ident(name)} ${attrs} ${pw}`);
  say(`${existed ? "updated" : "created"} role ${name}`);
}

async function main() {
  await client.connect();
  const { rows } = await client.query(
    "select rolsuper, current_database() as db from pg_roles where rolname = current_user",
  );
  if (!rows[0]?.rolsuper) throw new Error("LOCAL_ADMIN_DATABASE_URL must be a superuser");
  const db = rows[0].db;

  await ensureRole(
    "partnersync_migrator",
    "login createrole nosuperuser nocreatedb nobypassrls noreplication",
    PASSWORDS.partnersync_migrator,
  );
  await client.query(`grant create on database ${ident(db)} to partnersync_migrator`);
  say(`granted CREATE on database ${db} to partnersync_migrator`);

  // partnersync_app may already exist from the Phase 0 proof: it is kept, and only forced to have no extra power.
  await ensureRole("partnersync_app", `login ${noPower}`, PASSWORDS.partnersync_app);
  await ensureRole("partnersync_auth", `login ${noPower}`, PASSWORDS.partnersync_auth);
  await ensureRole("partnersync_definer", `nologin ${noPower}`);
  await client.query(
    "grant partnersync_definer to partnersync_migrator with admin true, inherit true, set true",
  );
  say("granted partnersync_definer to partnersync_migrator (admin, inherit, set)");

  // PgBouncer's auth_query login: it can run one function that returns one password hash.
  await ensureRole("pgbouncer_auth", "login", PASSWORDS.pgbouncer_auth);
  await client.query(`
    create or replace function public.pgbouncer_get_auth(p_usename text)
    returns table (usename name, passwd text)
    language sql security definer set search_path = pg_catalog, pg_temp
    as $$ select s.usename, s.passwd::text from pg_catalog.pg_shadow s where s.usename = p_usename $$;
    revoke all on function public.pgbouncer_get_auth(text) from public;
    grant execute on function public.pgbouncer_get_auth(text) to pgbouncer_auth;
  `);
  say("created function public.pgbouncer_get_auth(text), executable by pgbouncer_auth only");
}

try {
  await main();
  say("database setup done");
} catch (error) {
  console.error(`setup failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
