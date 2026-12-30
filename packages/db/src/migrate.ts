// Plain SQL migrations (ADR 0003). Run on a direct (session) connection, never through a transaction pooler:
// the advisory lock and the multi-statement files need one stable session.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

export interface RoleNames {
  app: string;
  auth: string;
  definer: string;
}

export const DEFAULT_ROLES: RoleNames = {
  app: "partnersync_app",
  auth: "partnersync_auth",
  definer: "partnersync_definer",
};

export interface Migration {
  name: string;
  /** SHA-256 of the file text before role names are substituted. */
  sha256: string;
  /** The SQL to run, with role placeholders replaced. */
  sql: string;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

export interface MigrateOptions {
  connectionString: string;
  roles?: RoleNames;
  dir?: string;
}

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,40}$/;
const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const PLACEHOLDER = /\{\{([a-z_]+)\}\}/g;

export class MigrationError extends Error {
  override name = "MigrationError";
}

export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL("../migrations", import.meta.url));
}

export function validateRoles(roles: RoleNames): RoleNames {
  for (const [key, value] of Object.entries(roles)) {
    if (!ROLE_NAME.test(value)) {
      throw new MigrationError(`Invalid ${key} role name (must match ${ROLE_NAME.source})`);
    }
  }
  return roles;
}

function substitute(file: string, text: string, roles: RoleNames): string {
  const values: Record<string, string> = {
    app_role: roles.app,
    auth_role: roles.auth,
    definer_role: roles.definer,
  };
  return text.replace(PLACEHOLDER, (_match, key: string) => {
    const value = values[key];
    if (value === undefined) {
      throw new MigrationError(`${file}: unknown placeholder {{${key}}}`);
    }
    return value;
  });
}

export async function loadMigrations(dir: string, roles: RoleNames): Promise<Migration[]> {
  validateRoles(roles);
  const entries = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const seen = new Set<string>();
  const migrations: Migration[] = [];
  for (const file of entries) {
    const match = FILE_NAME.exec(file);
    if (!match) throw new MigrationError(`${file}: migration files must be named NNNN_name.sql`);
    const prefix = match[1] ?? "";
    if (seen.has(prefix)) throw new MigrationError(`${file}: number ${prefix} is used twice`);
    seen.add(prefix);
    const text = await readFile(`${dir}/${file}`, "utf8");
    migrations.push({
      name: file,
      sha256: createHash("sha256").update(text).digest("hex"),
      sql: substitute(file, text, roles),
    });
  }
  return migrations;
}

type Applied = Map<string, string>;

/** Hard errors before anything runs: a changed or missing file that was already applied. */
export function checkApplied(migrations: Migration[], applied: Applied): void {
  const onDisk = new Map(migrations.map((m) => [m.name, m]));
  for (const [name, sha] of applied) {
    const file = onDisk.get(name);
    if (!file) throw new MigrationError(`${name}: applied earlier but the file is missing`);
    if (file.sha256 !== sha) {
      throw new MigrationError(`${name}: the file changed after it was applied (checksum differs)`);
    }
  }
  const lastApplied = [...applied.keys()].sort().pop();
  const early = migrations.find((m) => !applied.has(m.name) && lastApplied && m.name < lastApplied);
  if (early) {
    throw new MigrationError(`${early.name}: not applied, but a later migration is. Renumber it.`);
  }
}

const LOCK = "select pg_advisory_xact_lock(hashtextextended('partnersync.migrations', 0))";

async function ensureMetaTable(client: pg.Client): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(LOCK);
    await client.query("create schema if not exists ps_meta");
    await client.query(`create table if not exists ps_meta.migrations (
      name text primary key,
      sha256 text not null,
      applied_at timestamptz not null default now()
    )`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function readApplied(client: pg.Client): Promise<Applied> {
  const result = await client.query<{ name: string; sha256: string }>(
    "select name, sha256 from ps_meta.migrations order by name",
  );
  return new Map(result.rows.map((r) => [r.name, r.sha256]));
}

async function applyOne(client: pg.Client, migration: Migration): Promise<boolean> {
  await client.query("BEGIN");
  try {
    await client.query(LOCK);
    // Another runner may have applied it while we waited for the lock.
    const done = await client.query("select 1 from ps_meta.migrations where name = $1", [
      migration.name,
    ]);
    if (done.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(migration.sql);
    await client.query("insert into ps_meta.migrations (name, sha256) values ($1, $2)", [
      migration.name,
      migration.sha256,
    ]);
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    const reason = error instanceof Error ? error.message : "unknown error";
    throw new MigrationError(`${migration.name} failed: ${reason}`, { cause: error });
  }
}

export async function runMigrations(options: MigrateOptions): Promise<MigrateResult> {
  const roles = options.roles ?? DEFAULT_ROLES;
  const migrations = await loadMigrations(options.dir ?? defaultMigrationsDir(), roles);
  const client = new pg.Client({ connectionString: options.connectionString });
  await client.connect();
  try {
    await ensureMetaTable(client);
    const applied = await readApplied(client);
    checkApplied(migrations, applied);
    const result: MigrateResult = { applied: [], skipped: [] };
    for (const migration of migrations) {
      const ran = !applied.has(migration.name) && (await applyOne(client, migration));
      (ran ? result.applied : result.skipped).push(migration.name);
    }
    return result;
  } finally {
    await client.end();
  }
}
