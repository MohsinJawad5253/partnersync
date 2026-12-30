// Local and CI development only (P1-03, ADR 0024). Idempotent. Needs a superuser URL in LOCAL_ADMIN_DATABASE_URL
// and refuses anything that is not on this machine.
// It lets the app role call ps_identity.create_organization(text, text), which the migrations grant to the migration
// role only. That makes it easy to create an organisation while developing. Hosted environments never run this
// script: there the bootstrap script runs as the migration role.
// Run it after the migrations: the function must exist.
// Usage: LOCAL_ADMIN_DATABASE_URL=postgres://... node tools/db-dev/local-grants.mjs
import pg from "pg";

const adminUrl =
  process.env.LOCAL_ADMIN_DATABASE_URL ??
  "postgres://postgres:postgres-dev-only@127.0.0.1:54322/partnersync";

const host = new URL(adminUrl).hostname;
if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
  console.error("Refusing: LOCAL_ADMIN_DATABASE_URL must point at this machine");
  process.exit(2);
}

// The role name can be changed for throwaway databases in tests; it must look like a plain role name.
const appRole = process.env.LOCAL_APP_ROLE ?? "partnersync_app";
if (!/^[a-z_][a-z0-9_]{0,40}$/.test(appRole)) {
  console.error("Refusing: LOCAL_APP_ROLE is not a plain role name");
  process.exit(2);
}

const FUNCTION = "ps_identity.create_organization(text, text)";
const client = new pg.Client({ connectionString: adminUrl });

async function main() {
  await client.connect();
  const { rows } = await client.query("select rolsuper from pg_roles where rolname = current_user");
  if (!rows[0]?.rolsuper) throw new Error("LOCAL_ADMIN_DATABASE_URL must be a superuser");

  const exists = await client.query("select to_regprocedure($1) is not null as ok", [FUNCTION]);
  if (!exists.rows[0]?.ok) {
    throw new Error(`${FUNCTION} does not exist: run the migrations first`);
  }
  const role = await client.query("select 1 from pg_roles where rolname = $1", [appRole]);
  if (role.rowCount === 0) throw new Error(`role ${appRole} does not exist`);

  const before = await client.query("select has_function_privilege($1, $2, 'EXECUTE') as ok", [
    appRole,
    FUNCTION,
  ]);
  await client.query(`grant execute on function ${FUNCTION} to ${pg.escapeIdentifier(appRole)}`);
  console.log(
    before.rows[0]?.ok
      ? `${appRole} already could execute ${FUNCTION}; nothing changed`
      : `granted EXECUTE on ${FUNCTION} to ${appRole} (local development only)`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`local grants failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
