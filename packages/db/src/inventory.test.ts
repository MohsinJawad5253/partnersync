import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { defaultAllowlistPath, loadAllowlist, parseAllowlist } from "./inventory.js";

describe("rls-allowlist.json", () => {
  it("parses and lists the Better Auth tables, the migration table and the one tenant root", async () => {
    const list = await loadAllowlist();
    expect(list.exempt.map((e) => e.table).sort()).toEqual([
      "ps_auth.account",
      "ps_auth.session",
      "ps_auth.user",
      "ps_auth.verification",
      "ps_meta.migrations",
    ]);
    expect(list.tenantRoot).toEqual([{ table: "ps_app.organizations", key: "id" }]);
    expect(list.exempt.every((e) => e.reason.length >= 10)).toBe(true);
  });

  it("lists no tenant table as exempt (nothing in ps_app)", async () => {
    const text = await readFile(defaultAllowlistPath(), "utf8");
    const exempt = parseAllowlist(text).exempt.map((e) => e.table);
    expect(exempt.filter((t) => t.startsWith("ps_app."))).toEqual([]);
  });

  it.each([
    ["not an object", "[]", "must be an object"],
    ["extra key", '{"exempt":[],"tenantRoot":[],"more":1}', 'exactly "exempt" and "tenantRoot"'],
    ["missing key", '{"exempt":[]}', 'exactly "exempt" and "tenantRoot"'],
    ["not arrays", '{"exempt":{},"tenantRoot":[]}', "must be arrays"],
    [
      "bad table name",
      '{"exempt":[{"table":"users","reason":"a long enough reason"}],"tenantRoot":[]}',
      "schema.table",
    ],
    [
      "no reason",
      '{"exempt":[{"table":"a.b","reason":"short"}],"tenantRoot":[]}',
      "needs a reason",
    ],
    [
      "duplicate",
      '{"exempt":[{"table":"a.b","reason":"a long enough reason"},{"table":"a.b","reason":"a long enough reason"}],"tenantRoot":[]}',
      "listed twice",
    ],
    ["no key", '{"exempt":[],"tenantRoot":[{"table":"a.b"}]}', "needs a key"],
  ])("rejects a malformed file: %s", (_label, text, message) => {
    expect(() => parseAllowlist(text)).toThrow(message);
  });
});
