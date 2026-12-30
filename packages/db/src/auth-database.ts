// The database handle Better Auth uses (P1-06, ADR 0004). It connects as the auth role (partnersync_auth), never as the
// app role, and is the only other place in the repository that builds a pg pool, so the "only packages/db imports pg"
// rule (ESLint) still holds.
//
// Better Auth cannot take our `Db` wrapper: its Kysely adapter needs a Kysely dialect around a pg pool, and a
// non-default schema (`ps_auth`) can only be given in the dialect form of its `database` option
// (https://www.better-auth.com/docs/adapters/postgresql#use-a-non-default-schema, read 2026-12-30; same shape as the
// P1-01 spike, spikes/auth-rls/FINDINGS.md "Other observations").
//
// Pooler rules (same as db.ts): Kysely's PostgresDriver sends `client.query(sql, parameters)` with no statement name,
// so there are no named prepared statements; no session state is set; the pool gets no startup parameters beyond pg's
// defaults. Better Auth runs its own transactions on one client (`database.transaction: true`), which is fine on a
// transaction pooler because a transaction stays on one backend connection. Keep `max` at or below the pooler's pool
// size (spikes/auth-rls/FINDINGS.md, finding f).
import { PostgresDialect, type Dialect } from "kysely";
import pg from "pg";

export interface AuthDatabaseOptions {
  /** postgres:// URL of the auth role. */
  connectionString: string;
  /** Pool size. Default 5. */
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  /** Called when an idle client fails. The message can name a host, so nothing is logged by default. */
  onPoolError?: (error: Error) => void;
}

export interface AuthDatabase {
  /** Pass as `database.dialect` to Better Auth, together with `type: "postgres"`. */
  readonly dialect: Dialect;
  /** Closes the pool. Call once, after Better Auth has no more work. */
  end(): Promise<void>;
}

export function createAuthDatabase(options: AuthDatabaseOptions): AuthDatabase {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 5,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 10_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  pool.on("error", (error) => options.onPoolError?.(error));
  return {
    dialect: new PostgresDialect({ pool }),
    end: () => pool.end(),
  };
}
