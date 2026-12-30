// ADR 0004 / task P1-06: the Better Auth tables in packages/db/migrations/0002_better_auth_tables.sql must equal what the
// Better Auth CLI `generate` prints for the FINAL configuration. The configuration comes from `buildAuthOptions` (the
// options the running API uses), loaded by the CLI through auth/cli-config.ts. The CLI reads an empty throwaway database
// (it compares with what exists) and prints the SQL; nothing is applied.
//
// Comparison: comments are removed, whitespace is collapsed and statements are compared one by one, in order. Only the
// statements that create the schema, the tables and the indexes are compared; the hand-written grants in 0002 are not
// generated.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createFixture,
  requireServices,
  type Fixture,
} from "../../../../packages/db/src/test-support/fixture.js";

const run = promisify(execFile);
const apiRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const migration = join(
  apiRoot,
  "..",
  "..",
  "packages",
  "db",
  "migrations",
  "0002_better_auth_tables.sql",
);
const cli = join(apiRoot, "node_modules", "auth", "dist", "index.mjs");

let fx: Fixture;
let tmp = "";

beforeAll(async () => {
  await requireServices();
  fx = await createFixture(); // empty database: nothing is migrated on purpose
  tmp = await mkdtemp(join(tmpdir(), "ps-generate-"));
});

afterAll(async () => {
  if (tmp !== "") await rm(tmp, { recursive: true, force: true });
  await fx?.dispose();
});

/** Statement list without comments and with collapsed whitespace; only DDL that the generator can produce. */
export function normalise(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter((statement) => /^create (schema|table|index|unique index)\b/i.test(statement));
}

describe("the committed Better Auth SQL (migration 0002)", () => {
  it("normalise keeps only the DDL and ignores comments, case of layout and the grants", () => {
    expect(
      normalise(
        `-- c\ncreate table  a (\n id int ); -- tail\ngrant select on a to b;\ncreate index i on a (id);`,
      ),
    ).toEqual(["create table a ( id int )", "create index i on a (id)"]);
  });

  it("equals the output of `auth generate` for the final configuration", async () => {
    const out = join(tmp, "generated.sql");
    const { stdout, stderr } = await run(
      process.execPath,
      [cli, "generate", "--config", "src/auth/cli-config.ts", "--output", out, "-y"],
      {
        cwd: apiRoot,
        env: {
          ...process.env,
          PS_GENERATE_DATABASE_URL: fx.migratorUrl,
          BETTER_AUTH_TELEMETRY: "0",
          NO_COLOR: "1",
        },
        timeout: 120_000,
      },
    );
    expect(stdout + stderr).toMatch(/generated successfully/i);
    const generated = normalise(await readFile(out, "utf8"));
    const committed = normalise(await readFile(migration, "utf8"));
    expect(generated.length).toBeGreaterThanOrEqual(8); // schema, 4 tables, 3 indexes
    // If this fails the final configuration needs a table change: add a NEW migration, never edit 0002.
    expect(committed).toEqual(generated);
  });
});
