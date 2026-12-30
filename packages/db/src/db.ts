// The only place that talks to Postgres at runtime (ADR 0009, ADR 0003).
//
// Rules this file enforces so the code also works behind a transaction-mode pooler (Supabase, local PgBouncer):
// - never a named prepared statement: `query` takes a string and a values array and nothing else;
// - no session state: the organisation is set with set_config(..., true), which lasts for one transaction;
// - no startup parameters beyond what `pg` sends by default (a pooler may reject them).
import pg from "pg";

export type Values = readonly unknown[];

export interface QueryResult<R> {
  rows: R[];
  rowCount: number;
}

export type Row = Record<string, unknown>;

/** What code inside a transaction can do. It cannot reach the client or the pool. */
export interface Tx {
  query<R extends Row = Row>(text: string, values?: Values): Promise<QueryResult<R>>;
}

export interface Db extends Tx {
  /** Runs fn in one transaction without an organisation. Tenant tables return no rows. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Runs fn in one transaction with app.org_id set for that transaction only. */
  withOrg<T>(organizationId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  end(): Promise<void>;
}

export interface DbOptions {
  connectionString: string;
  /** Pool size. Default 5. */
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  /** Called when an idle client fails. The message can name a host, so nothing is logged by default. */
  onPoolError?: (error: Error) => void;
}

/** The small part of a pg client this module uses. Tests give a fake. */
export interface ClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  release(error?: Error | boolean): void;
}

export interface PoolLike {
  query: ClientLike["query"];
  connect(): Promise<ClientLike>;
  end(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new TypeError("organizationId must be a UUID");
  }
  return value.toLowerCase();
}

/** Throws unless the call is exactly (text) or (text, values[]). A config object would let a caller name a statement. */
export function assertPlainQuery(args: readonly unknown[]): void {
  const [text, values] = args;
  if (typeof text !== "string") {
    throw new TypeError(
      "query text must be a string (a config object or a named statement is not allowed)",
    );
  }
  if (values !== undefined && !Array.isArray(values)) {
    throw new TypeError("query values must be an array");
  }
  if (args.length > 2) throw new TypeError("query takes only text and values");
}

async function run<R extends Row>(
  target: ClientLike | PoolLike,
  text: string,
  values: Values | undefined,
): Promise<QueryResult<R>> {
  const result = await target.query(text, values === undefined ? undefined : [...values]);
  return { rows: result.rows as R[], rowCount: result.rowCount ?? 0 };
}

function makeTx(client: ClientLike): Tx {
  return {
    async query<R extends Row = Row>(...args: [text: string, values?: Values]) {
      assertPlainQuery(args);
      return run<R>(client, args[0], args[1]);
    },
  };
}

async function inTransaction<T>(
  pool: PoolLike,
  setup: ((client: ClientLike) => Promise<void>) | undefined,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    if (setup) await setup(client);
    const result = await fn(makeTx(client));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // The connection is in an unknown state: have the pool destroy it instead of reusing it.
      broken = rollbackError instanceof Error ? rollbackError : new Error("rollback failed");
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

/** Wraps any pool-like object. `createDb` uses it with a real pg pool; unit tests use it with a fake. */
export function createDbFromPool(pool: PoolLike): Db {
  return {
    async query<R extends Row = Row>(...args: [text: string, values?: Values]) {
      assertPlainQuery(args);
      return run<R>(pool, args[0], args[1]);
    },
    transaction: (fn) => inTransaction(pool, undefined, fn),
    async withOrg(organizationId, fn) {
      const org = assertUuid(organizationId);
      return inTransaction(
        pool,
        async (client) => {
          await client.query("select set_config('app.org_id', $1, true)", [org]);
        },
        fn,
      );
    },
    end: () => pool.end(),
  };
}

export function createDb(options: DbOptions): Db {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 5,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 10_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  pool.on("error", (error) => options.onPoolError?.(error));
  return createDbFromPool(pool as unknown as PoolLike);
}
