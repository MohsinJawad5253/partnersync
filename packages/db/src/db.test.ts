import { describe, expect, it } from "vitest";
import { createDbFromPool, type ClientLike, type PoolLike } from "./db.js";

const ORG = "11111111-1111-1111-1111-111111111111";

type Call = [text: unknown, values: unknown];

function fakePool(failOn?: string) {
  const calls: Call[] = [];
  const events: string[] = [];
  let released = 0;
  let releaseArg: unknown;
  const query: ClientLike["query"] = async (...args: unknown[]) => {
    calls.push([args[0], args[1]]);
    if (failOn && args[0] === failOn) throw new Error(`boom on ${failOn}`);
    return { rows: [{ ok: true }], rowCount: 1 };
  };
  const client: ClientLike = {
    query,
    release(arg) {
      released += 1;
      releaseArg = arg;
    },
  };
  const pool: PoolLike = {
    query,
    connect: async () => {
      events.push("connect");
      return client;
    },
    end: async () => {
      events.push("end");
    },
  };
  return { pool, calls, events, released: () => released, releaseArg: () => releaseArg };
}

describe("query guard", () => {
  it.each([
    ["a config object", { text: "select 1" }],
    ["a named statement", { name: "x", text: "select 1" }],
    ["a rowMode config", { text: "select 1", rowMode: "array" }],
    ["a number", 5],
    ["undefined", undefined],
  ])("refuses %s before touching the pool", async (_label, bad) => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    await expect(db.query(bad as never)).rejects.toThrow(TypeError);
    expect(f.calls).toHaveLength(0);
    expect(f.events).toHaveLength(0);
  });

  it("refuses values that are not an array", async () => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    await expect(db.query("select $1", "x" as never)).rejects.toThrow("array");
    await expect(db.query("select $1", { 0: "x" } as never)).rejects.toThrow("array");
    expect(f.calls).toHaveLength(0);
  });

  it("refuses a third argument (a callback or a name)", async () => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    const query = db.query as (...args: unknown[]) => Promise<unknown>;
    await expect(query("select 1", [], "name")).rejects.toThrow("only text and values");
    expect(f.calls).toHaveLength(0);
  });

  it("passes plain text and values through, unnamed", async () => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    const result = await db.query("select $1::int", [1]);
    expect(result).toEqual({ rows: [{ ok: true }], rowCount: 1 });
    expect(f.calls).toEqual([["select $1::int", [1]]]);
  });

  it("does not expose the pool or a client", () => {
    const db = createDbFromPool(fakePool().pool);
    expect(Object.keys(db).sort()).toEqual(["end", "query", "transaction", "withOrg"]);
  });
});

describe("withOrg", () => {
  it("runs BEGIN, set_config with a local flag, the callback, then COMMIT, and releases", async () => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    const out = await db.withOrg(ORG.toUpperCase(), async (tx) => {
      await tx.query("select 1");
      expect(Object.keys(tx)).toEqual(["query"]);
      return "done";
    });
    expect(out).toBe("done");
    expect(f.calls).toEqual([
      ["BEGIN", undefined],
      ["select set_config('app.org_id', $1, true)", [ORG]],
      ["select 1", undefined],
      ["COMMIT", undefined],
    ]);
    expect(f.released()).toBe(1);
    expect(f.releaseArg()).toBeUndefined();
  });

  it("rolls back, rethrows the original error and releases when the callback fails", async () => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    await expect(
      db.withOrg(ORG, async () => {
        throw new Error("callback failed");
      }),
    ).rejects.toThrow("callback failed");
    expect(f.calls.map((c) => c[0])).toEqual([
      "BEGIN",
      "select set_config('app.org_id', $1, true)",
      "ROLLBACK",
    ]);
    expect(f.released()).toBe(1);
  });

  it("destroys the connection when the rollback itself fails", async () => {
    const f = fakePool("ROLLBACK");
    const db = createDbFromPool(f.pool);
    await expect(
      db.withOrg(ORG, async () => {
        throw new Error("callback failed");
      }),
    ).rejects.toThrow("callback failed");
    expect(f.released()).toBe(1);
    expect(f.releaseArg()).toBeInstanceOf(Error);
  });

  it.each([
    "",
    "not-a-uuid",
    "11111111-1111-1111-1111-11111111111",
    `${ORG}'; drop table x;--`,
    null,
    7,
  ])("refuses organization id %j before touching the pool", async (bad) => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    await expect(db.withOrg(bad as never, async () => 1)).rejects.toThrow("UUID");
    expect(f.events).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
  });

  it("sends every statement unnamed: only a string and an optional array", async () => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    await db.withOrg(ORG, (tx) => tx.query("select $1", ["x"]));
    await db.transaction((tx) => tx.query("select 2"));
    for (const [text, values] of f.calls) {
      expect(typeof text).toBe("string");
      expect(values === undefined || Array.isArray(values)).toBe(true);
    }
  });
});

describe("transaction", () => {
  it("does not set an organization", async () => {
    const f = fakePool();
    const db = createDbFromPool(f.pool);
    await db.transaction((tx) => tx.query("select 1"));
    expect(f.calls.map((c) => c[0])).toEqual(["BEGIN", "select 1", "COMMIT"]);
  });

  it("ends the pool", async () => {
    const f = fakePool();
    await createDbFromPool(f.pool).end();
    expect(f.events).toEqual(["end"]);
  });
});
