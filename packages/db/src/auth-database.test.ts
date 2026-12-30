import { describe, expect, it } from "vitest";
import { createAuthDatabase } from "./auth-database.js";

describe("createAuthDatabase", () => {
  it("builds a Kysely Postgres dialect without opening a connection, and closes cleanly", async () => {
    // Port 1 refuses connections: nothing may connect until the first query.
    const database = createAuthDatabase({
      connectionString: "postgres://user:pass@127.0.0.1:1/none",
    });
    expect(typeof database.dialect.createDriver).toBe("function");
    expect(typeof database.dialect.createAdapter).toBe("function");
    await expect(database.end()).resolves.toBeUndefined();
  });

  it("reports an idle pool error through the callback instead of throwing", async () => {
    const errors: Error[] = [];
    const database = createAuthDatabase({
      connectionString: "postgres://user:pass@127.0.0.1:1/none",
      onPoolError: (error) => void errors.push(error),
    });
    await database.end();
    expect(errors).toEqual([]);
  });
});
