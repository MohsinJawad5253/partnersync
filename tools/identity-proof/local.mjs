// The local rehearsal of the identity proof (P1-13): a stand-in for a hosted Supabase project on the local twin.
//
// What it makes, with a throwaway prefix (default `idrh`), all through the local superuser the dev setup already uses:
//   - an admin role that is NOT a superuser (login, createrole, no createdb, no bypassrls): the stand-in for Supabase's
//     `postgres` role. It owns an otherwise empty database, as `postgres` owns its project database;
//   - that database (`<prefix>_proof`);
//   - two NOLOGIN roles named `<prefix>_anon` and `<prefix>_authenticated`: stand-ins for the Supabase Data API roles.
// The product roles (`<prefix>_app`, `<prefix>_auth`, `<prefix>_definer`) are NOT made here: the migrations create them,
// exactly as on a new hosted project, and the proof sets their passwords as the admin.
// Everything is local only: the superuser URL must name this machine, and every password below is a throwaway value.
import { createConnection } from "node:net";
import pg from "pg";

const q = pg.escapeIdentifier;
const lit = pg.escapeLiteral;

export const DEFAULT_SUPERUSER_URL =
  "postgres://postgres:postgres-dev-only@127.0.0.1:54322/partnersync";
export const PREFIX_RE = /^[a-z][a-z0-9]{1,9}$/;
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];

export function localNames(prefix = "idrh") {
  if (!PREFIX_RE.test(prefix)) {
    throw new Error("IDENTITY_PROOF_LOCAL_PREFIX must be 2 to 10 lowercase letters or digits");
  }
  return {
    prefix,
    database: `${prefix}_proof`,
    admin: `${prefix}_admin`,
    roles: { app: `${prefix}_app`, auth: `${prefix}_auth`, definer: `${prefix}_definer` },
    dataApiRoles: [`${prefix}_anon`, `${prefix}_authenticated`],
    passwords: {
      admin: `${prefix}-admin-dev-only`,
      app: `${prefix}-app-dev-only-pw`,
      auth: `${prefix}-auth-dev-only-pw`,
    },
  };
}

export function assertLocalUrl(url) {
  const host = new URL(url).hostname;
  if (!LOCAL_HOSTS.includes(host)) {
    throw new Error("Refusing: the local rehearsal only runs against a Postgres on this machine");
  }
}

function withUser(base, user, password, database, port) {
  const u = new URL(base);
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  if (port !== undefined) u.port = String(port);
  return u.toString();
}

/**
 * The URLs of the rehearsal. `sessionPort` is the port of a PgBouncer in session mode, or null when none is running:
 * then the direct connection stands in for it (`sessionIsDirect`).
 */
export function localUrls(names, superuserUrl, { transactionPort, sessionPort }) {
  const direct = (user, password) => withUser(superuserUrl, user, password, names.database);
  const via = (user, password, port) =>
    withUser(superuserUrl, user, password, names.database, port);
  const sessionIsDirect = sessionPort === null;
  const sessionUrl = (user, password) =>
    sessionIsDirect ? direct(user, password) : via(user, password, sessionPort);
  return {
    sessionIsDirect,
    admin: direct(names.admin, names.passwords.admin),
    appSession: sessionUrl(names.roles.app, names.passwords.app),
    appTransaction: via(names.roles.app, names.passwords.app, transactionPort),
    authSession: sessionUrl(names.roles.auth, names.passwords.auth),
    authTransaction: via(names.roles.auth, names.passwords.auth, transactionPort),
  };
}

/** TCP probe, injectable for tests. */
export function probePort(port, host = "127.0.0.1", timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * Decides which session-mode port to use. An explicit LOCAL_SESSION_POOLER_PORT that cannot be reached is an error; the
 * default port (6433) that cannot be reached falls back to the direct connection, which the output says out loud.
 */
export async function chooseSessionPort(env, probe = probePort) {
  const explicit = env.LOCAL_SESSION_POOLER_PORT;
  const port = Number(explicit ?? "6433");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("LOCAL_SESSION_POOLER_PORT must be a port number");
  }
  if (await probe(port)) return port;
  if (explicit !== undefined && explicit !== "") {
    throw new Error("LOCAL_SESSION_POOLER_PORT names a port where nothing is listening");
  }
  return null;
}

export function transactionPort(env) {
  const port = Number(env.LOCAL_POOLER_PORT ?? "6432");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("LOCAL_POOLER_PORT must be a port number");
  }
  return port;
}

async function superuser(url) {
  assertLocalUrl(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const { rows } = await client.query("select rolsuper from pg_roles where rolname = current_user");
  if (!rows[0]?.rolsuper) {
    await client.end();
    throw new Error("LOCAL_ADMIN_DATABASE_URL must be a superuser (local development only)");
  }
  return client;
}

async function roleExists(client, name) {
  return (await client.query("select 1 from pg_roles where rolname = $1", [name])).rowCount > 0;
}

/** Idempotent. Creates what is missing and resets the admin password; never touches a database that has data. */
export async function prepareLocal(names, superuserUrl) {
  const client = await superuser(superuserUrl);
  try {
    const attrs = "login createrole nosuperuser nocreatedb nobypassrls noreplication";
    const verb = (await roleExists(client, names.admin)) ? "alter" : "create";
    await client.query(
      `${verb} role ${q(names.admin)} with ${attrs} password ${lit(names.passwords.admin)}`,
    );
    for (const role of names.dataApiRoles) {
      if (!(await roleExists(client, role))) await client.query(`create role ${q(role)} nologin`);
    }
    const db = await client.query("select 1 from pg_database where datname = $1", [names.database]);
    if (db.rowCount === 0) {
      await client.query(`create database ${q(names.database)} owner ${q(names.admin)}`);
    }
  } finally {
    await client.end();
  }
}

/** Drops the whole rehearsal: the database and every role it made, including roles the migrations created. */
export async function resetLocal(names, superuserUrl) {
  const client = await superuser(superuserUrl);
  try {
    await client.query(`drop database if exists ${q(names.database)} with (force)`);
    for (const role of [
      names.roles.app,
      names.roles.auth,
      names.roles.definer,
      ...names.dataApiRoles,
      names.admin,
    ]) {
      await client.query(`drop role if exists ${q(role)}`);
    }
  } finally {
    await client.end();
  }
}
