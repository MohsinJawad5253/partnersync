// The default membership resolver against a real Postgres, direct and through the PgBouncer twin (transaction pooling),
// as the app role (partnersync_app-like, no BYPASSRLS). Run with `pnpm test:db`; it fails (never skips) when Postgres or
// the pooler is down. The fixture is shared with packages/db's database tests (a throwaway database and roles).
import request from "supertest";
import { createDb, type Db } from "@partnersync/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createDbMembershipResolver } from "./pipeline.js";
import { silentLogger } from "./logger.js";
import { fakeSessions, testConfig, testRoutes } from "./test-support/app.js";
import {
  createFixture,
  requireServices,
  type Fixture,
} from "../../../packages/db/src/test-support/fixture.js";
import { seedMember, seedOrg, seedUser } from "../../../packages/db/src/test-support/identity.js";

let fx: Fixture;
let orgA = "";
let orgB = "";
let adminMembership = "";
const dbs: Db[] = [];

beforeAll(async () => {
  await requireServices({ pooler: true });
  fx = await createFixture();
  await fx.migrate();
  await fx.setPasswords();
  for (const id of ["ann", "pat", "zed"]) await seedUser(fx, id, `${id}@example.test`);
  orgA = await seedOrg(fx, "Org A", "ann");
  orgB = await seedOrg(fx, "Org B", "ann");
  adminMembership = await seedMember(fx, orgA, "ann", "admin");
  await seedMember(fx, orgA, "pat", "viewer");
  await seedMember(fx, orgB, "ann", "viewer");
});

afterAll(async () => {
  await Promise.all(dbs.map((db) => db.end()));
  await fx?.dispose();
});

function open(pooled: boolean): Db {
  const db = createDb({ connectionString: fx.urlFor(fx.roles.app, { pooled }), max: 3 });
  dbs.push(db);
  return db;
}

describe.each([
  ["direct", false],
  ["through the pooler", true],
] as const)("createDbMembershipResolver %s", (_label, pooled) => {
  it("returns the role and membership id of a member, and null for a non-member, a wrong organisation and an unknown one", async () => {
    const resolve = createDbMembershipResolver(open(pooled));
    expect(await resolve("ann", orgA)).toEqual({ membershipId: adminMembership, role: "admin" });
    expect((await resolve("ann", orgB))?.role).toBe("viewer");
    expect(await resolve("pat", orgB)).toBeNull(); // a member of A only, asking about B
    expect(await resolve("zed", orgA)).toBeNull(); // in no organisation
    expect(await resolve("nobody", orgA)).toBeNull(); // no such user
    expect(await resolve("ann", "33333333-3333-4333-8333-333333333333")).toBeNull(); // no such organisation
  });

  it("does not cache: a role change and a removal made behind its back show on the next call", async () => {
    const resolve = createDbMembershipResolver(open(pooled));
    expect((await resolve("pat", orgA))?.role).toBe("viewer");
    await fx.admin(
      "update ps_app.memberships set role = 'finance' where organization_id = $1 and user_id = 'pat'",
      [orgA],
    );
    expect((await resolve("pat", orgA))?.role).toBe("finance");
    await fx.admin(
      "delete from ps_app.memberships where organization_id = $1 and user_id = 'pat'",
      [orgA],
    );
    expect(await resolve("pat", orgA)).toBeNull();
    await seedMember(fx, orgA, "pat", "viewer"); // put it back for the other run
  });

  it("works under concurrency on a small pool, with each caller seeing their own answer", async () => {
    const resolve = createDbMembershipResolver(open(pooled));
    const answers = await Promise.all(
      Array.from({ length: 30 }, (_, i) => resolve(i % 2 === 0 ? "ann" : "zed", orgA)),
    );
    answers.forEach((answer, i) => {
      if (i % 2 === 0) expect(answer?.role).toBe("admin");
      else expect(answer).toBeNull();
    });
  });

  it("serves the HTTP pipeline: 404 for a non-member, 403 without permission, 200 for an Admin, in the same app", async () => {
    const app = createApp({
      config: testConfig(),
      db: open(pooled),
      sessionResolver: fakeSessions,
      logger: silentLogger,
      extraRoutes: testRoutes,
    });
    const get = (user: string, org: string) =>
      request(app).get("/v1/test/members").set("x-test-user", user).set("X-Organization-Id", org);
    expect((await get("zed", orgA)).status).toBe(404);
    expect((await get("pat", orgA)).status).toBe(403);
    const ok = await get("ann", orgA);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ actorUserId: "ann", organizationId: orgA, role: "admin" });
    // ann is a viewer in B: the same person, another organisation, another answer
    expect((await get("ann", orgB)).status).toBe(403);
  });
});
