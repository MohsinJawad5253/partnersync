// The roles in the domain package equal the roles the database accepts (P1-04). Needs Docker services.
import { ROLES } from "@partnersync/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "./test-support/fixture.js";

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
  await fx.migrate();
});

afterAll(async () => {
  await fx?.dispose();
});

/** The quoted values in a definition such as: CHECK ((role = ANY (ARRAY['admin'::text, 'viewer'::text]))). */
function quotedValues(definition: string): string[] {
  return [...definition.matchAll(/'((?:[^']|'')*)'/g)].map((m) =>
    (m[1] ?? "").replaceAll("''", "'"),
  );
}

async function roleValues(table: string, constraint: string): Promise<string[]> {
  const { rows } = await fx.admin<{ def: string }>(
    `select pg_get_constraintdef(c.oid) as def
       from pg_constraint c
       join pg_class t on t.oid = c.conrelid
       join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'ps_app' and t.relname = $1 and c.conname = $2 and c.contype = 'c'`,
    [table, constraint],
  );
  expect(rows, `${table}.${constraint} must exist`).toHaveLength(1);
  return quotedValues(rows[0]?.def ?? "");
}

describe("roles in the database and in the domain package", () => {
  it("memberships_role_check allows exactly the domain roles", async () => {
    const values = await roleValues("memberships", "memberships_role_check");
    expect(new Set(values)).toEqual(new Set(ROLES));
    expect(values).toHaveLength(ROLES.length);
  });

  it("invitations_role_check allows exactly the domain roles", async () => {
    const values = await roleValues("invitations", "invitations_role_check");
    expect(new Set(values)).toEqual(new Set(ROLES));
    expect(values).toHaveLength(ROLES.length);
  });

  it("the parser reads quoted values and nothing else", () => {
    expect(quotedValues("CHECK ((role = ANY (ARRAY['a'::text, 'b_c'::text])))")).toEqual([
      "a",
      "b_c",
    ]);
    expect(quotedValues("CHECK ((x > 1))")).toEqual([]);
  });
});
