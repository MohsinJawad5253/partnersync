import { describe, expect, it } from "vitest";
import { createDbMembershipResolver } from "./pipeline.js";

const ORG = "11111111-1111-4111-8111-111111111111";

function fakeDb(rows: { membership_id: string; role: string }[]) {
  const calls: { text: string; values: unknown }[] = [];
  const db = {
    query: async (text: string, values?: readonly unknown[]) => {
      calls.push({ text, values });
      return { rows, rowCount: rows.length };
    },
  };
  return { db: db as never, calls };
}

describe("createDbMembershipResolver (no database)", () => {
  it("calls ps_identity.get_membership with the user and the organisation as parameters, on every call", async () => {
    const { db, calls } = fakeDb([{ membership_id: "m1", role: "finance" }]);
    const resolve = createDbMembershipResolver(db);
    expect(await resolve("u1", ORG)).toEqual({ membershipId: "m1", role: "finance" });
    expect(await resolve("u1", ORG)).toEqual({ membershipId: "m1", role: "finance" });
    expect(calls).toHaveLength(2); // nothing cached
    expect(calls[0]?.text).toBe(
      "select membership_id, role from ps_identity.get_membership($1, $2)",
    );
    expect(calls[0]?.values).toEqual(["u1", ORG]);
  });

  it("returns null when there is no row", async () => {
    expect(await createDbMembershipResolver(fakeDb([]).db)("u1", ORG)).toBeNull();
  });

  it("fails closed on a role it does not know", async () => {
    const resolve = createDbMembershipResolver(fakeDb([{ membership_id: "m1", role: "owner" }]).db);
    await expect(resolve("u1", ORG)).rejects.toThrow("unknown role");
  });
});
