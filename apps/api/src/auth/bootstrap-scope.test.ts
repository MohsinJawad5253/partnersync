// ADR 0004 condition 5: the bootstrap path past the sign-up gate is not reachable over HTTP. The HTTP side is tested
// against the real API in bootstrap.db.test.ts; this file tests the marker itself and who may import it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { inBootstrapScope, runInBootstrapScope } from "./bootstrap-scope.js";

const src = join(dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|mts)$/.test(name) ? [path] : [];
  });
}

describe("the bootstrap scope", () => {
  it("is off by default, on only inside the call, and gone afterwards", async () => {
    expect(inBootstrapScope()).toBe(false);
    const inside = await runInBootstrapScope(async () => {
      await Promise.resolve();
      return inBootstrapScope();
    });
    expect(inside).toBe(true);
    expect(inBootstrapScope()).toBe(false);
  });

  it("is not visible to work running at the same time outside the scope", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const scoped = runInBootstrapScope(async () => {
      await gate;
      return inBootstrapScope();
    });
    const outside = (async () => {
      await Promise.resolve();
      return inBootstrapScope();
    })();
    release();
    expect(await outside).toBe(false);
    expect(await scoped).toBe(true);
  });

  it("is only imported by the gate (create-auth.ts) and by the bootstrap script, never by a route or a handler", () => {
    const importers = sourceFiles(src)
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) =>
        /from\s+["'][^"']*bootstrap-scope(\.js)?["']/.test(readFileSync(file, "utf8")),
      )
      .map((file) => relative(src, file))
      .sort();
    expect(importers).toEqual([join("auth", "create-auth.ts"), "bootstrap.ts"].sort());
  });

  it("exports no way to switch the marker on without a function body to run", async () => {
    const mod = await import("./bootstrap-scope.js");
    expect(Object.keys(mod).sort()).toEqual(["inBootstrapScope", "runInBootstrapScope"]);
  });
});
