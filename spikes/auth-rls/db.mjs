// Creates and drops the throwaway database and its roles. Uses the local superuser URL only for this.
import pg from "pg";
import { ADMIN_DB_URL, ADMIN_URL, DB_NAME, ROLES, ROLE_NAMES, url } from "./config.mjs";

const lit = (s) => pg.escapeLiteral(s);
const ident = (s) => pg.escapeIdentifier(s);

async function withClient(connectionString, fn) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const noPower = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION";

export async function setupDatabase() {
  await withClient(ADMIN_URL, async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${ident(DB_NAME)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${ident(DB_NAME)}`);
    for (const [role, password] of Object.entries(ROLES)) {
      const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]))
        .rowCount;
      if (!exists) {
        await admin.query(`CREATE ROLE ${ident(role)} LOGIN PASSWORD ${lit(password)} ${noPower}`);
      } else if (role !== "partnersync_app") {
        // A leftover from an earlier spike run. partnersync_app may belong to the other local proof, so it is never altered.
        await admin.query(`ALTER ROLE ${ident(role)} LOGIN PASSWORD ${lit(password)} ${noPower}`);
      }
    }
  });
  await withClient(ADMIN_DB_URL, async (db) => {
    await db.query(`REVOKE ALL ON DATABASE ${ident(DB_NAME)} FROM PUBLIC`);
    for (const role of ROLE_NAMES)
      await db.query(`GRANT CONNECT ON DATABASE ${ident(DB_NAME)} TO ${ident(role)}`);
    // The migration role creates the ps_auth schema itself (the generated SQL starts with CREATE SCHEMA).
    await db.query(`GRANT CREATE ON DATABASE ${ident(DB_NAME)} TO spike_migrator`);
    // PgBouncer's auth_query function: the only thing pgbouncer_auth can do. It reads one password hash.
    await db.query(`
      CREATE FUNCTION public.pgbouncer_get_auth(p_usename text)
      RETURNS TABLE (usename name, passwd text)
      LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $$ SELECT s.usename, s.passwd FROM pg_catalog.pg_shadow s WHERE s.usename = p_usename $$;
      REVOKE ALL ON FUNCTION public.pgbouncer_get_auth(text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION public.pgbouncer_get_auth(text) TO pgbouncer_auth;
    `);
  });
}

export async function cleanup() {
  const dropped = [];
  const kept = [];
  await withClient(ADMIN_URL, async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${ident(DB_NAME)} WITH (FORCE)`);
    for (const role of ROLE_NAMES) {
      try {
        await admin.query(`DROP ROLE IF EXISTS ${ident(role)}`);
        dropped.push(role);
      } catch (e) {
        // 2BP01: the role still owns or has privileges on objects in another database (for example the
        // other local proof uses partnersync_app). Leave it alone.
        if (e.code === "2BP01") kept.push(role);
        else throw e;
      }
    }
  });
  return { dropped, kept };
}

export async function applySql(role, sqlText) {
  await withClient(url(role), (c) => c.query(sqlText));
}

export { withClient };
