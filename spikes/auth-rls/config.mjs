// Throwaway spike values. Every password here is a local-only development value, not a secret.
// The roles are cluster-wide, so only these five are ever created or dropped by this spike.
export const DB_NAME = "spike_auth";
export const HOST = "127.0.0.1";
export const PG_PORT = 54322;
export const PGB_PORT = 6432;
export const ADMIN_URL = "postgres://postgres:postgres-dev-only@127.0.0.1:54322/partnersync";

export const ADMIN_DB_URL = ADMIN_URL.replace(/\/partnersync$/, `/${DB_NAME}`);

export const ROLES = {
  pgbouncer_auth: "pgb-auth-dev-only",
  partnersync_auth: "auth-dev-only",
  partnersync_app: "app-dev-only",
  spike_migrator: "migrator-dev-only",
};
// Dropped by --cleanup. Order matters little; the database is dropped first.
export const ROLE_NAMES = Object.keys(ROLES);

export const AUTH_SCHEMA = "ps_auth";

// SPIKE_DIRECT=1 is a development switch only: it sends "pooled" connections straight to Postgres, and the
// run then reports item 6 as FAIL. The real run always goes through PgBouncer.
export const DIRECT_MODE = process.env.SPIKE_DIRECT === "1";

export const url = (role, { pooled = false, db = DB_NAME } = {}) =>
  `postgres://${role}:${ROLES[role]}@${HOST}:${pooled && !DIRECT_MODE ? PGB_PORT : PG_PORT}/${db}`;
