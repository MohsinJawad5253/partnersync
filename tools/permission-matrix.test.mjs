// Run with: node --test tools/permission-matrix.test.mjs
// Fails when docs/permission-matrix.md shows a table that differs from the one generated from packages/domain.
// Fix: node tools/gen-permission-matrix.mjs --write
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ACTIONS, ROLES } from "../packages/domain/src/permissions.ts";
import { DOC, END, START, generateTable, withTable } from "./gen-permission-matrix.mjs";

test("the table in docs/permission-matrix.md equals the generated one", async () => {
  const text = await readFile(DOC, "utf8");
  assert.equal(text.split(START).length, 2, "exactly one start marker");
  assert.equal(text.split(END).length, 2, "exactly one end marker");
  const shown = text.slice(text.indexOf(START) + START.length, text.indexOf(END)).trim();
  assert.equal(
    shown,
    generateTable(),
    "docs/permission-matrix.md is out of date: run node tools/gen-permission-matrix.mjs --write",
  );
  assert.equal(withTable(text), text, "rewriting the table must change nothing");
});

test("the generated table has one row per action and a yes or no for every role", () => {
  const lines = generateTable().split("\n");
  assert.equal(lines.length, 2 + ACTIONS.length + 1);
  for (const line of lines.slice(2, 2 + ACTIONS.length)) {
    const cells = line.split("|").map((c) => c.trim());
    const roleCells = cells.slice(2, 2 + ROLES.length);
    assert.equal(roleCells.length, ROLES.length);
    for (const c of roleCells) assert.ok(c === "yes" || c === "no", line);
  }
});

test("withTable refuses a document without markers", () => {
  assert.throws(() => withTable("no markers here"), /markers/);
});
