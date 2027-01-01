// Checks that the pg and prepared-statement rules in eslint.config.js fire where they should (P1-02).
// Run with: node --test tools/lint-rules.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { ESLint } from "eslint";

const eslint = new ESLint({ cwd: new URL("..", import.meta.url).pathname });

async function rules(code, filePath) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.map((m) => `${m.ruleId}: ${m.message}`);
}

const importPg = 'import pg from "pg";\nexport const p = pg;\n';

test("importing pg is an error outside packages/db, tools and spikes", async () => {
  for (const file of ["apps/api/src/x.ts", "packages/domain/src/x.ts", "apps/worker/src/x.ts"]) {
    const out = await rules(importPg, file);
    assert.ok(
      out.some((m) => m.startsWith("no-restricted-imports") && m.includes("Only packages/db")),
      `${file}: ${out.join(" | ")}`,
    );
  }
  assert.ok(
    (await rules('import { Pool } from "pg/lib/pool";\nnew Pool();\n', "apps/api/src/y.ts")).some(
      (m) => m.startsWith("no-restricted-imports"),
    ),
  );
});

test("a dynamic import of pg is an error in apps and packages other than db", async () => {
  const out = await rules('export const load = () => import("pg");\n', "apps/api/src/z.ts");
  assert.ok(
    out.some((m) => m.startsWith("no-restricted-syntax") && m.includes("Only packages/db")),
    out.join(" | "),
  );
});

test("importing pg is allowed in packages/db, tools and spikes", async () => {
  for (const file of ["packages/db/src/x.ts", "tools/x.mjs", "spikes/auth-rls/x.mjs"]) {
    const out = await rules(importPg, file);
    assert.deepEqual(
      out.filter((m) => m.startsWith("no-restricted")),
      [],
      file,
    );
  }
});

test("a .prepare() call is an error in apps and packages, including packages/db", async () => {
  const code = "export const f = (db: { prepare(s: string): void }) => db.prepare('select 1');\n";
  for (const file of ["apps/api/src/p.ts", "packages/domain/src/p.ts", "packages/db/src/p.ts"]) {
    const out = await rules(code, file);
    assert.ok(
      out.some((m) => m.startsWith("no-restricted-syntax") && m.includes("transaction pooler")),
      `${file}: ${out.join(" | ")}`,
    );
  }
});

test("apps/web may not import pg, @partnersync/db or @partnersync/api, statically or dynamically (P1-12)", async () => {
  for (const code of [
    'import pg from "pg";\nexport const p = pg;\n',
    'import { createDb } from "@partnersync/db";\nexport const d = createDb;\n',
    'import { createApp } from "@partnersync/api";\nexport const a = createApp;\n',
    'import x from "@partnersync/db/dist/index.js";\nexport const y = x;\n',
  ]) {
    for (const file of ["apps/web/src/x.ts", "apps/web/src/app/p.tsx", "apps/web/server.mjs"]) {
      const out = await rules(code, file);
      assert.ok(
        out.some((m) => m.startsWith("no-restricted-imports")),
        `${file}: ${code.split("\n")[0]} -> ${out.join(" | ")}`,
      );
    }
  }
  for (const code of [
    'export const load = () => import("@partnersync/db");\n',
    'export const load = () => import("pg");\n',
  ]) {
    const out = await rules(code, "apps/web/src/z.ts");
    assert.ok(
      out.some((m) => m.startsWith("no-restricted-syntax")),
      out.join(" | "),
    );
  }
});

test("apps/web may import contracts and the domain package (to decide what to show)", async () => {
  const out = await rules(
    'import { roleSchema } from "@partnersync/contracts";\nimport { can } from "@partnersync/domain";\nexport const a = [roleSchema, can];\n',
    "apps/web/src/ok.ts",
  );
  assert.deepEqual(
    out.filter((m) => m.startsWith("no-restricted")),
    [],
  );
});

test("other method calls and files are not affected", async () => {
  const out = await rules(
    "export const f = (a: { run(): void }) => a.run();\n",
    "apps/api/src/q.ts",
  );
  assert.deepEqual(out, []);
});
