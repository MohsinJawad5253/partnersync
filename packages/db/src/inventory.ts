// Introspection checks that CI runs against a freshly migrated database (ADR 0024, "Checks that run in CI").
// They only read the catalogs. Each returns a list of problems; an empty list means the database passes.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** Anything with a pg-style query method (a pg Client or Pool, or a fake). */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

async function select<R>(db: Queryable, text: string, values?: unknown[]): Promise<R[]> {
  return (await db.query(text, values)).rows as R[];
}

export interface RlsAllowlist {
  exempt: { table: string; reason: string }[];
  tenantRoot: { table: string; key: string }[];
}

export function defaultAllowlistPath(): string {
  return fileURLToPath(new URL("../rls-allowlist.json", import.meta.url));
}

const TABLE_NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

/** Reads and validates the allowlist. Throws with a clear message when the file is malformed. */
export function parseAllowlist(text: string): RlsAllowlist {
  const data: unknown = JSON.parse(text);
  const fail = (why: string): never => {
    throw new Error(`rls-allowlist.json: ${why}`);
  };
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return fail("must be an object");
  }
  const record = data as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys !== "exempt,tenantRoot") return fail('must have exactly "exempt" and "tenantRoot"');
  const exempt = record.exempt;
  const tenantRoot = record.tenantRoot;
  if (!Array.isArray(exempt) || !Array.isArray(tenantRoot)) {
    return fail('"exempt" and "tenantRoot" must be arrays');
  }
  const seen = new Set<string>();
  const claim = (table: unknown): string => {
    if (typeof table !== "string" || !TABLE_NAME.test(table)) {
      return fail(`table names are "schema.table", got ${JSON.stringify(table)}`);
    }
    if (seen.has(table)) return fail(`${table} is listed twice`);
    seen.add(table);
    return table;
  };
  return {
    exempt: exempt.map((entry: unknown) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const table = claim(e.table);
      if (typeof e.reason !== "string" || e.reason.trim().length < 10) {
        return fail(`${table} needs a reason`);
      }
      return { table, reason: e.reason };
    }),
    tenantRoot: tenantRoot.map((entry: unknown) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const table = claim(e.table);
      if (typeof e.key !== "string" || e.key.length === 0) return fail(`${table} needs a key`);
      return { table, key: e.key };
    }),
  };
}

export async function loadAllowlist(path: string = defaultAllowlistPath()): Promise<RlsAllowlist> {
  return parseAllowlist(await readFile(path, "utf8"));
}

interface TableRow {
  fq: string;
  rls: boolean;
  forced: boolean;
  policies: number;
  has_org: boolean;
  columns: string[];
}

/**
 * Every table in a non-system schema is exempt (allowlist, with a reason), a tenant root keyed by its own column, or
 * has an organization_id column. Every other table has row security enabled and forced and at least one policy.
 * An allowlist entry for a table that does not exist is a problem too.
 */
export async function checkRlsInventory(db: Queryable, allowlist: RlsAllowlist): Promise<string[]> {
  const rows = await select<TableRow>(
    db,
    `select n.nspname || '.' || c.relname as fq,
            c.relrowsecurity as rls,
            c.relforcerowsecurity as forced,
            (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
            exists (select 1 from pg_attribute a
                    where a.attrelid = c.oid and a.attname = 'organization_id' and a.attnum > 0
                      and not a.attisdropped) as has_org,
            array(select a.attname::text from pg_attribute a
                  where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p')
       and n.nspname not in ('pg_catalog', 'information_schema')
       and n.nspname not like 'pg\\_toast%'
       and n.nspname not like 'pg\\_temp\\_%'
     order by 1`,
  );
  const problems: string[] = [];
  const byName = new Map(rows.map((r) => [r.fq, r]));
  const exempt = new Set(allowlist.exempt.map((e) => e.table));
  const roots = new Map(allowlist.tenantRoot.map((e) => [e.table, e.key]));

  for (const table of [...exempt, ...roots.keys()]) {
    if (!byName.has(table))
      problems.push(`${table}: listed in rls-allowlist.json but does not exist`);
  }
  for (const [table, key] of roots) {
    const row = byName.get(table);
    if (row && !row.columns.includes(key)) {
      problems.push(`${table}: tenant root key column "${key}" does not exist`);
    }
  }

  for (const row of rows) {
    if (exempt.has(row.fq)) continue;
    if (!roots.has(row.fq) && !row.has_org) {
      problems.push(
        `${row.fq}: has no organization_id column and is not in rls-allowlist.json (exempt or tenantRoot)`,
      );
    }
    if (!row.rls) problems.push(`${row.fq}: row-level security is not enabled`);
    if (!row.forced)
      problems.push(`${row.fq}: row-level security is not forced (FORCE ROW LEVEL SECURITY)`);
    if (row.policies === 0) problems.push(`${row.fq}: has no row-level security policy`);
  }
  return problems;
}

export interface FunctionInventoryOptions {
  definerRole: string;
  /** When given, also checks that this role has no privilege at all on ps_auth. */
  appRole?: string;
}

interface FunctionRow {
  signature: string;
  secdef: boolean;
  owner: string;
  config: string[] | null;
  public_execute: boolean;
}

const SEARCH_PATH = "search_path=pg_catalog, pg_temp";

/** The rules for ps_identity functions and the definer role. */
export async function checkFunctionInventory(
  db: Queryable,
  options: FunctionInventoryOptions,
): Promise<string[]> {
  const problems: string[] = [];
  const { definerRole, appRole } = options;

  const functions = await select<FunctionRow>(
    db,
    `select p.oid::regprocedure::text as signature,
            p.prosecdef as secdef,
            pg_get_userbyid(p.proowner) as owner,
            p.proconfig as config,
            exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_execute
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'ps_identity'
     order by 1`,
  );
  for (const f of functions) {
    if (!f.secdef) problems.push(`${f.signature}: is not SECURITY DEFINER`);
    if (f.owner !== definerRole)
      problems.push(`${f.signature}: owned by ${f.owner}, not ${definerRole}`);
    if (!(f.config ?? []).includes(SEARCH_PATH)) {
      problems.push(`${f.signature}: no fixed search_path (expected "${SEARCH_PATH}")`);
    }
    if (f.public_execute) problems.push(`${f.signature}: executable by PUBLIC`);
  }

  const outside = await select<{ signature: string }>(
    db,
    `select p.oid::regprocedure::text as signature
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where p.prosecdef and n.nspname like 'ps\\_%' and n.nspname <> 'ps_identity'
     order by 1`,
  );
  for (const f of outside) {
    problems.push(`${f.signature}: SECURITY DEFINER function outside schema ps_identity`);
  }

  const role = await select<{ canlogin: boolean; super: boolean; bypass: boolean }>(
    db,
    "select rolcanlogin as canlogin, rolsuper as super, rolbypassrls as bypass from pg_roles where rolname = $1",
    [definerRole],
  );
  const definer = role[0];
  if (!definer) {
    problems.push(`role ${definerRole}: does not exist`);
  } else {
    if (definer.canlogin) problems.push(`role ${definerRole}: can log in`);
    if (definer.super) problems.push(`role ${definerRole}: is a superuser`);
    if (definer.bypass) problems.push(`role ${definerRole}: has BYPASSRLS`);

    const create = await select<{ nspname: string }>(
      db,
      `select nspname from pg_namespace
       where has_schema_privilege($1, oid, 'CREATE') and nspname not like 'pg\\_temp\\_%' order by 1`,
      [definerRole],
    );
    for (const s of create) problems.push(`role ${definerRole}: has CREATE on schema ${s.nspname}`);

    const tables = await select<{ fq: string }>(
      db,
      `select n.nspname || '.' || c.relname as fq
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'ps_auth' and c.relkind in ('r', 'p')
         and has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       order by 1`,
      [definerRole],
    );
    for (const t of tables) {
      problems.push(`role ${definerRole}: has a table-level privilege on ${t.fq}`);
    }
  }

  if (appRole !== undefined) {
    const schema = await select<{ usage: boolean; create: boolean }>(
      db,
      `select has_schema_privilege($1, 'ps_auth', 'USAGE') as usage,
              has_schema_privilege($1, 'ps_auth', 'CREATE') as "create"`,
      [appRole],
    );
    if (schema[0]?.usage || schema[0]?.create) {
      problems.push(`role ${appRole}: has a privilege on schema ps_auth`);
    }
    const tables = await select<{ fq: string }>(
      db,
      `select n.nspname || '.' || c.relname as fq
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'ps_auth' and c.relkind in ('r', 'p')
         and (has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
              or has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
       order by 1`,
      [appRole],
    );
    for (const t of tables) problems.push(`role ${appRole}: has a privilege on ${t.fq}`);
  }
  return problems;
}
