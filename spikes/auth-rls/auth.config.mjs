// Used only by the Better Auth CLI `generate` command (see README). It connects as the migration role,
// directly to Postgres, so the CLI can read the (empty) schema and print the SQL. It never runs the SQL.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { makeAuth } from "./auth.mjs";
import { url } from "./config.mjs";

export const auth = makeAuth({
  pool: new pg.Pool({ connectionString: url("spike_migrator"), max: 1 }),
  baseURL: "http://127.0.0.1:3000",
  secret: randomBytes(32).toString("hex"),
});
