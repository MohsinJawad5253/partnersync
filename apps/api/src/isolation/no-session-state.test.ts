// P1-11: the pooled-connection tests rely on `app.org_id` being set in ONE place, for one transaction only
// (`set_config(..., true)` in packages/db/src/db.ts). A handler that set it itself, or changed any other session state
// (SET, SET ROLE, set_config with a false third argument), could leak an organisation to the next request on a pooled
// connection (PgBouncer transaction mode shares server connections). This test reads the code of the API and fails when a
// non-test source file contains such a statement, so a handler cannot do it unnoticed.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "test-support" ? [] : sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

const SESSION_STATE = [
  /set_config\s*\(/i,
  /\bset\s+(local|session)\b/i,
  /\bset\s+role\s+(?!=)[a-z_"']/i, // `update ... set role = $1` is a column, not the session role
  /\bset\s+search_path\b/i,
  /\breset\s+(all|role)\b/i,
  /\bpg_advisory_lock\s*\(/i, // a session-level lock outlives the transaction on a pooled connection
];

describe("no handler or helper of the API sets database session state", () => {
  const files = sources(SRC);

  it("reads a sensible number of files", () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it("finds no set_config, SET, SET ROLE, RESET or session-level advisory lock in the non-test sources", () => {
    const hits: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const pattern of SESSION_STATE) {
        // Comments may talk about it; the statements are inside string literals, so look at non-comment lines only.
        const code = text
          .split("\n")
          .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
          .join("\n");
        if (pattern.test(code)) hits.push(`${file.slice(SRC.length)}: ${pattern}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("the check can fail: it recognises each statement in a made-up line", () => {
    for (const sql of [
      "select set_config('app.org_id', $1, false)",
      "set local app.org_id = 'x'",
      "SET SESSION AUTHORIZATION x",
      "set role partnersync_app",
      "reset all",
      "select pg_advisory_lock(1)",
    ]) {
      expect(
        SESSION_STATE.some((p) => p.test(sql)),
        sql,
      ).toBe(true);
    }
  });
});
