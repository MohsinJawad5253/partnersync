import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkApplied, DEFAULT_ROLES, loadMigrations, type Migration } from "./migrate.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ps-migrations-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = (name: string, text: string) => writeFile(join(dir, name), text);
const roles = { app: "x_app", auth: "x_auth", definer: "x_definer" };

describe("loadMigrations", () => {
  it("returns files in order and ignores files that are not .sql", async () => {
    await write("0002_b.sql", "select 2;");
    await write("0001_a.sql", "select 1;");
    await write("README.md", "notes");
    const list = await loadMigrations(dir, roles);
    expect(list.map((m) => m.name)).toEqual(["0001_a.sql", "0002_b.sql"]);
  });

  it("takes the checksum before substitution, so other role names give the same checksum", async () => {
    const text = "grant usage on schema s to {{app_role}};";
    await write("0001_a.sql", text);
    const a = await loadMigrations(dir, roles);
    const b = await loadMigrations(dir, DEFAULT_ROLES);
    expect(a[0]?.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    expect(b[0]?.sha256).toBe(a[0]?.sha256);
  });

  it("substitutes the three placeholders everywhere", async () => {
    await write("0001_a.sql", "{{app_role}} {{auth_role}} {{definer_role}} {{app_role}}");
    const [m] = await loadMigrations(dir, roles);
    expect(m?.sql).toBe("x_app x_auth x_definer x_app");
  });

  it("leaves array literals and braces that are not placeholders alone", async () => {
    await write("0001_a.sql", "select '{{1,2},{3,4}}'::int[];");
    const [m] = await loadMigrations(dir, roles);
    expect(m?.sql).toBe("select '{{1,2},{3,4}}'::int[];");
  });

  it.each(["Bad", "1abc", "has-dash", "a b", 'q"uote', "", "x".repeat(42), "semi;colon"])(
    "rejects the role name %j",
    async (bad) => {
      await write("0001_a.sql", "select 1;");
      await expect(loadMigrations(dir, { ...roles, app: bad })).rejects.toThrow("app role name");
    },
  );

  it("accepts a role name of 41 characters", async () => {
    await write("0001_a.sql", "select 1;");
    await expect(
      loadMigrations(dir, { ...roles, auth: `a${"b".repeat(40)}` }),
    ).resolves.toHaveLength(1);
  });

  it("rejects an unknown placeholder and names the file", async () => {
    await write("0001_a.sql", "select '{{superuser_role}}';");
    await expect(loadMigrations(dir, roles)).rejects.toThrow(
      "0001_a.sql: unknown placeholder {{superuser_role}}",
    );
  });

  it("rejects a badly named file and a duplicated number", async () => {
    await write("one.sql", "select 1;");
    await expect(loadMigrations(dir, roles)).rejects.toThrow("NNNN_name.sql");
    await rm(join(dir, "one.sql"));
    await write("0001_a.sql", "select 1;");
    await write("0001_b.sql", "select 1;");
    await expect(loadMigrations(dir, roles)).rejects.toThrow("used twice");
  });

  it("returns an empty list for an empty directory", async () => {
    await expect(loadMigrations(dir, roles)).resolves.toEqual([]);
  });
});

describe("checkApplied", () => {
  const m = (name: string, sha256: string): Migration => ({ name, sha256, sql: "" });

  it("passes when the applied files are unchanged and present", () => {
    expect(() =>
      checkApplied([m("0001_a.sql", "h1"), m("0002_b.sql", "h2")], new Map([["0001_a.sql", "h1"]])),
    ).not.toThrow();
  });

  it("names the file whose checksum changed", () => {
    expect(() => checkApplied([m("0001_a.sql", "new")], new Map([["0001_a.sql", "old"]]))).toThrow(
      "0001_a.sql: the file changed",
    );
  });

  it("names an applied file that is missing from disk", () => {
    expect(() => checkApplied([], new Map([["0001_a.sql", "h"]]))).toThrow(
      "0001_a.sql: applied earlier but the file is missing",
    );
  });

  it("rejects a new file numbered before one that is already applied", () => {
    expect(() =>
      checkApplied([m("0001_a.sql", "h1"), m("0002_b.sql", "h2")], new Map([["0002_b.sql", "h2"]])),
    ).toThrow("0001_a.sql: not applied");
  });
});
