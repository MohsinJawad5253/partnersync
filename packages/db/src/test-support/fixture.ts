// Throwaway database and roles for the *.db.test.ts files. Needs the local superuser URL, only to create and drop
// the throwaway database and the roles whose names start with a random prefix such as `t7k3_`.
import { randomInt } from "node:crypto";
import { createConnection } from "node:net";
import pg from "pg";
import { runMigrations, type MigrateResult, type RoleNames } from "../migrate.js";

export const ADMIN_URL =
  process.env.LOCAL_ADMIN_DATABASE_URL ??
  "postgres://postgres:postgres-dev-only@127.0.0.1:54322/partnersync";
export const POOLER_PORT = Number(process.env.LOCAL_POOLER_PORT ?? "6432");

const HINT =
  "Start the services with `docker compose up -d` and run `node tools/db-dev/setup.mjs`.";
const STALE_MS = 15 * 60_000;
const MARK = "partnersync-test:";
const SUFFIXES = ["app", "auth", "definer", "migrator", "other"] as const;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const PASSWORDS = { migrator: "migrator-dev-only", login: "login-dev-only" };

export function urlFor(base: string, user: string, password: string, db: string, port?: number) {
  const u = new URL(base);
  u.username = user;
  u.password = password;
  u.pathname = `/${db}`;
  if (port !== undefined) u.port = String(port);
  return u.toString();
}

export async function oneShot<R extends pg.QueryResultRow = pg.QueryResultRow>(
  url: string,
  sql: string,
  values?: unknown[],
): Promise<pg.QueryResult<R>> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query<R>(sql, values);
  } finally {
    await client.end();
  }
}

function assertLocal(): void {
  const host = new URL(ADMIN_URL).hostname;
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
    throw new Error("The database tests only run against a Postgres on this machine");
  }
}

/** Fails (does not skip) when Postgres or the pooler cannot be reached. */
export async function requireServices(options: { pooler?: boolean } = {}): Promise<void> {
  assertLocal();
  try {
    await oneShot(ADMIN_URL, "select 1");
  } catch {
    throw new Error(`Postgres is not reachable. ${HINT}`);
  }
  if (!options.pooler) return;
  try {
    // A bare TCP check is enough here; the real login is exercised by the tests themselves.
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: POOLER_PORT });
      socket.once("connect", () => {
        socket.end();
        resolve();
      });
      socket.once("error", reject);
    });
  } catch {
    throw new Error(`The pooler is not reachable on port ${POOLER_PORT}. ${HINT}`);
  }
}

const randomPrefix = () =>
  "t" + Array.from({ length: 3 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

export interface Fixture {
  prefix: string;
  dbName: string;
  roles: RoleNames;
  migrator: string;
  migratorUrl: string;
  /** Superuser connection to the cluster's main database. */
  clusterUrl: string;
  /** Superuser connection to the throwaway database. */
  adminDbUrl: string;
  /** Login URL for a role of this fixture, direct or through the pooler. */
  urlFor(role: string, options?: { pooled?: boolean; password?: string }): string;
  admin<R extends pg.QueryResultRow = pg.QueryResultRow>(
    sql: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
  cluster<R extends pg.QueryResultRow = pg.QueryResultRow>(
    sql: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
  migrate(dir?: string): Promise<MigrateResult>;
  /** Sets the development passwords on the login roles. Done after migrating, as the superuser. */
  setPasswords(): Promise<void>;
  dispose(): Promise<void>;
}

const q = pg.escapeIdentifier;

async function dropRole(clusterUrl: string, role: string): Promise<void> {
  try {
    await oneShot(clusterUrl, `drop owned by ${q(role)}`);
  } catch {
    // The role may not exist.
  }
  await oneShot(clusterUrl, `drop role if exists ${q(role)}`).catch(() => undefined);
}

async function dropFixtureObjects(prefix: string): Promise<void> {
  const db = `${prefix}_db`;
  await oneShot(ADMIN_URL, `drop database if exists ${q(db)} with (force)`).catch(() => undefined);
  for (const suffix of SUFFIXES) await dropRole(ADMIN_URL, `${prefix}_${suffix}`);
}

/**
 * Removes what crashed runs left behind. The migrator role is created first and carries the start time in its
 * comment, so a prefix is stale when its migrator is gone or older than 15 minutes. A running fixture is never touched.
 */
export async function sweepLeftovers(): Promise<void> {
  const roles = await oneShot<{ rolname: string; comment: string | null }>(
    ADMIN_URL,
    `select rolname, shobj_description(oid, 'pg_authid') as comment from pg_roles
     where rolname ~ '^t[a-z0-9]{3}_(app|auth|definer|migrator|other)$'`,
  );
  const dbs = await oneShot<{ datname: string }>(
    ADMIN_URL,
    "select datname from pg_database where datname ~ '^t[a-z0-9]{3}_db$'",
  );
  const started = new Map<string, number>();
  for (const { rolname, comment } of roles.rows) {
    if (!rolname.endsWith("_migrator")) continue;
    const at = Number(comment?.startsWith(MARK) ? comment.slice(MARK.length) : NaN);
    started.set(rolname.slice(0, 4), at);
  }
  const prefixes = new Set([
    ...roles.rows.map((r) => r.rolname.slice(0, 4)),
    ...dbs.rows.map((d) => d.datname.slice(0, 4)),
  ]);
  const now = Date.now();
  for (const prefix of prefixes) {
    const at = started.get(prefix);
    if (at === undefined || !Number.isFinite(at) || now - at > STALE_MS) {
      await dropFixtureObjects(prefix);
    }
  }
}

export async function createFixture(): Promise<Fixture> {
  await requireServices();
  await sweepLeftovers().catch(() => undefined);
  const prefix = randomPrefix();
  const dbName = `${prefix}_db`;
  const roles: RoleNames = {
    app: `${prefix}_app`,
    auth: `${prefix}_auth`,
    definer: `${prefix}_definer`,
  };
  const migrator = `${prefix}_migrator`;
  const stamp = `${MARK}${Date.now()}`;
  const clusterUrl = ADMIN_URL;
  const adminDbUrl = (() => {
    const u = new URL(ADMIN_URL);
    u.pathname = `/${dbName}`;
    return u.toString();
  })();
  const migratorUrl = urlFor(ADMIN_URL, migrator, PASSWORDS.migrator, dbName);

  try {
    await oneShot(
      clusterUrl,
      `create role ${q(migrator)} login createrole nosuperuser nocreatedb nobypassrls noreplication password ${pg.escapeLiteral(PASSWORDS.migrator)}`,
    );
    await oneShot(clusterUrl, `comment on role ${q(migrator)} is ${pg.escapeLiteral(stamp)}`);
    await oneShot(clusterUrl, `create database ${q(dbName)} owner ${q(migrator)}`);
  } catch (error) {
    await dropFixtureObjects(prefix);
    throw error;
  }

  const fixture: Fixture = {
    prefix,
    dbName,
    roles,
    migrator,
    migratorUrl,
    clusterUrl,
    adminDbUrl,
    urlFor(role, options = {}) {
      const port = options.pooled ? POOLER_PORT : undefined;
      return urlFor(ADMIN_URL, role, options.password ?? PASSWORDS.login, dbName, port);
    },
    admin: (sql, values) => oneShot(adminDbUrl, sql, values),
    cluster: (sql, values) => oneShot(clusterUrl, sql, values),
    migrate: (dir) =>
      runMigrations({ connectionString: migratorUrl, roles, ...(dir ? { dir } : {}) }),
    async setPasswords() {
      for (const role of [roles.app, roles.auth]) {
        await oneShot(
          clusterUrl,
          `alter role ${q(role)} password ${pg.escapeLiteral(PASSWORDS.login)}`,
        );
      }
    },
    async dispose() {
      await dropFixtureObjects(prefix);
    },
  };
  return fixture;
}
