// pg helpers: a Client that records every statement's text (never its parameter values) and flags named
// prepared statements, plus a small server/HTTP helper set used by the checks.
import pg from "pg";

export function makePool({ connectionString, sink, tag, stats, max = 3 }) {
  class LoggingClient extends pg.Client {
    query(config, ...rest) {
      const isObject = typeof config === "object" && config !== null;
      const text = isObject ? config.text : config;
      const name = isObject ? config.name : undefined;
      const hasValues = isObject ? Array.isArray(config.values) : Array.isArray(rest[0]);
      stats.queries.push({ tag, text: String(text), named: Boolean(name) });
      sink.quiet(
        `[sql:${tag}] ${name ? `(NAMED ${name}) ` : ""}${text}${hasValues ? " [params omitted]" : ""}`,
      );
      return super.query(config, ...rest);
    }
  }
  const pool = new pg.Pool({ connectionString, max, Client: LoggingClient });
  pool.on("error", (e) => sink.quiet(`[pool:${tag}] idle client error: ${e.message}`));
  return pool;
}

export async function oneShot(connectionString, fn) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

// Returns the Postgres error code (or "ok") for a statement run on a fresh connection.
export async function tryQuery(connectionString, text) {
  try {
    await oneShot(connectionString, (c) => c.query(text));
    return "ok";
  } catch (e) {
    return e.code ?? `error:${e.message}`;
  }
}
