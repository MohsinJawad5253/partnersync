// P1-11, the API isolation suite: two organisations with overlapping data (same names, same invited email, a person in
// both, equal timestamps), every route of the registry (test-support/isolation/cases-data.ts), real Better Auth and the
// real database, directly and through the PgBouncer twin. Run with `pnpm test:db`.
//
// What every organisation route is asked (the generic part, so a new route gets it by adding one registry entry):
//   1. a person who is NOT a member of the organisation gets 404 with the same body as for an organisation that does not
//      exist, and nothing in the database changes;
//   2. the other organisation's id inside your own organisation (also for a person who belongs to both) gets 404 with the
//      same body as an id that exists nowhere, and nothing changes;
//   3. reads show exactly their own organisation's ids, never a string that belongs to the other;
//   4. a person who belongs to BOTH organisations as the target changes in the header's organisation only;
//   5. the control: an Admin of an organisation, its own ids: the documented status, and the other organisation is untouched.
// The meta-test (route-meta.test.ts) makes sure no route escapes this file. What already existed and is NOT repeated here:
// the per-route role matrix and the last-Admin rules (members.db.test.ts, invitations.db.test.ts, reset-links.db.test.ts),
// the audit log's own cross-organisation checks (audit-log.db.test.ts), the pipeline (membership.db.test.ts).
import { ORGANIZATION_HEADER } from "@partnersync/contracts";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, type SignedUp } from "../test-support/auth-harness.js";
import { CASES } from "../test-support/isolation/cases-data.js";
import type { OrgCase, Req, Tools } from "../test-support/isolation/cases.js";
import {
  buildWorld,
  signUpCallers,
  snapshotAll,
  snapshotOrg,
  type Callers,
  type World,
} from "../test-support/isolation/world.js";

type Which = "A" | "B";
const other = (which: Which): Which => (which === "A" ? "B" : "A");
const errorOf = (res: { body: unknown }) => {
  const error = (res.body as { error?: { code?: string; message?: string } }).error;
  return { code: error?.code, message: error?.message };
};
const text = (res: { body: unknown }) => JSON.stringify(res.body);

describe.each([
  ["directly", false],
  ["through the pooler", true],
] as const)("API isolation, database %s", (_label, pooled) => {
  let h: Harness;
  let c: Callers;

  beforeAll(async () => {
    h = await createHarness({ pooled });
    c = await signUpCallers(h);
  });
  afterAll(async () => {
    await h?.dispose();
  });

  const toolsFor = (w: World): Tools => ({
    h,
    w,
    call: (who: SignedUp | null, req: Req, org: string | null) => {
      const r = request(h.app)[req.method](req.path);
      if (who !== null) r.set("Authorization", `Bearer ${who.bearer}`);
      if (org !== null) r.set(ORGANIZATION_HEADER, org);
      return req.body === undefined ? r : r.send(req.body);
    },
    all: () => snapshotAll(h),
    org: (id) => snapshotOrg(h, id),
  });
  const freshTools = async (): Promise<Tools> => toolsFor(await buildWorld(h, c));

  it("the callers are real people with real bearer tokens, and the world is not trivial", async () => {
    const t = await freshTools();
    const { w } = t;
    expect((await t.call(w.c.both, { method: "get", path: "/v1/me" }, null)).status).toBe(200);
    expect(w.A.name).toBe(w.B.name); // the same organisation name
    expect(w.A.invitations[0]?.email).toBe(w.B.invitations[0]?.email); // the same invited email
    expect(w.A.userIds.filter((id) => w.B.userIds.includes(id)).sort()).toEqual(
      [w.c.both.userId, w.twin.userId].sort(),
    ); // two people in both
    const stamps = await h.fx.admin<{ n: string }>(
      "select count(distinct created_at)::text as n from ps_app.memberships where organization_id in ($1, $2)",
      [w.A.id, w.B.id],
    );
    expect(stamps.rows[0]?.n).toBe("1"); // equal timestamps
    // 2 invitations, 4 audit rows (2 written by create_organization, 2 seeded) and 1 reset link in each.
    for (const which of ["A", "B"] as const) {
      expect(w.org(which).invitations).toHaveLength(2);
      expect(w.org(which).auditIds).toHaveLength(4);
      expect(w.org(which).resetLinkIds).toHaveLength(1);
    }
  });

  for (const [key, entry] of Object.entries(CASES)) {
    if (entry.kind === "org") defineOrgCase(key, entry);
    else if (entry.kind === "custom") {
      it(`${key}: ${entry.note}`, async () => entry.run(await freshTools()));
    } else if (entry.kind === "public") {
      it(`${key}: ${entry.note}`, async () => {
        const t = await freshTools();
        const { w } = t;
        for (const who of [null, w.c.both]) {
          for (const org of [null, w.A.id, w.B.id]) {
            const res = await t.call(who, { method: "get", path: entry.path }, org);
            expect(res.status).toBe(200);
            const body = text(res);
            for (const secret of [...w.exclusive("A"), ...w.exclusive("B")])
              expect(body).not.toContain(secret);
          }
        }
      });
    }
  }

  function defineOrgCase(key: string, entry: OrgCase): void {
    describe(key, () => {
      // Tests 1 to 3 and the extra probes change nothing (each proves it with a snapshot), so they share one world.
      let t: Tools;
      beforeAll(async () => {
        t = await freshTools();
      });
      const target = (w: World, which: Which): string | undefined => entry.target?.(w, which);
      const req = (w: World, which: Which): Req => entry.request(target(w, which), w);

      it("a person who is not a member gets the same 404 as for an organisation that does not exist, and nothing changes", async () => {
        const { w } = t;
        const before = await t.all();
        const cases: [SignedUp, Which][] = [
          [w.c.outsider, "A"],
          [w.c.adminB, "A"],
          [w.c.outsider, "B"],
          [w.c.adminA, "B"],
          [w.c.viewerA, "B"],
        ];
        for (const [who, which] of cases) {
          const refused = await t.call(who, req(w, which), w.org(which).id);
          const unknown = await t.call(who, req(w, which), randomUUID());
          expect(refused.status, `${key} as a non-member of ${which}`).toBe(404);
          expect(errorOf(refused)).toEqual({ code: "not_found", message: "Not found" });
          expect(errorOf(refused)).toEqual(errorOf(unknown));
          for (const secret of w.exclusive(which)) expect(text(refused)).not.toContain(secret);
        }
        expect(await t.all()).toEqual(before);
      });

      if (entry.unknown !== undefined && entry.target !== undefined) {
        it("the other organisation's id in your own organisation is the same 404 as an id that exists nowhere, and nothing changes", async () => {
          const { w } = t;
          const before = await t.all();
          const combos: [SignedUp, Which][] = [
            [w.c.adminA, "A"],
            [w.c.adminB, "B"],
            [w.c.both, "A"],
            [w.c.both, "B"],
          ];
          for (const [who, own] of combos) {
            const foreignId = entry.target?.(w, other(own)) ?? "";
            const refused = await t.call(who, entry.request(foreignId, w), w.org(own).id);
            const nowhere = await t.call(who, entry.request(entry.unknown?.(), w), w.org(own).id);
            expect(refused.status, `${key}: ${own}'s caller with ${other(own)}'s id`).toBe(404);
            expect(errorOf(refused)).toEqual({ code: "not_found", message: "Not found" });
            expect(errorOf(refused)).toEqual(errorOf(nowhere));
            expect(text(refused)).not.toContain(foreignId);
            for (const secret of w.exclusive(other(own)))
              expect(text(refused)).not.toContain(secret);
          }
          expect(await t.all()).toEqual(before);
        });
      }

      if (entry.listed !== undefined && entry.expected !== undefined) {
        it("a read shows exactly the organisation of the header, for a person in one and for a person in both, alternating", async () => {
          const { w } = t;
          const before = await t.all();
          const sorted = (ids: string[]) => [...ids].sort();
          const sequence: [SignedUp, Which][] = [
            [w.c.adminA, "A"],
            [w.c.both, "A"],
            [w.c.both, "B"],
            [w.c.adminB, "B"],
            ...Array.from({ length: 10 }, (_v, i): [SignedUp, Which] => [
              w.c.both,
              i % 2 === 0 ? "A" : "B",
            ]),
          ];
          for (const [who, which] of sequence) {
            const res = await t.call(who, entry.request(undefined, w), w.org(which).id);
            expect(res.status, `${key} ${which}`).toBe(entry.okStatus);
            const ids = entry.listed?.(res.body) ?? [];
            expect(sorted(ids), `${key} for ${which}`).toEqual(
              sorted(await (entry.expected?.(t, which) ?? [])),
            );
            for (const secret of w.exclusive(other(which))) expect(text(res)).not.toContain(secret);
          }
          // A person who belongs to one organisation only has no way in to the other.
          expect((await t.call(w.c.adminA, entry.request(undefined, w), w.B.id)).status).toBe(404);
          expect(await t.all()).toEqual(before);
        });
      }

      if (entry.extra !== undefined) {
        it("extra probes of this route", async () => {
          await entry.extra?.(t);
        });
      }

      if (entry.twin !== undefined) {
        const twin = entry.twin;
        it.each(["A", "B"] as const)(
          "a person who belongs to both organisations is acted on in organisation %s only",
          async (which) => {
            const fresh = await freshTools();
            const { w } = fresh;
            const mine = await fresh.org(w.org(which).id);
            const theirs = await fresh.org(w.org(other(which)).id);
            const res = await fresh.call(
              w.c.both,
              entry.request(w.twin.userId, w),
              w.org(which).id,
            );
            expect(res.status, `${key} on the twin in ${which}`).toBe(twin.status);
            expect(await fresh.org(w.org(other(which)).id), "the other organisation").toEqual(
              theirs,
            );
            const stillThere = await h.fx.admin(
              "select 1 from ps_app.memberships where organization_id = $1 and user_id = $2",
              [w.org(other(which)).id, w.twin.userId],
            );
            expect(stillThere.rows).toHaveLength(1);
            if (twin.status < 300 && entry.request(w.twin.userId, w).method !== "get") {
              expect(await fresh.org(w.org(which).id), "the header's organisation").not.toEqual(
                mine,
              );
            }
          },
        );
      }

      it.each(["A", "B"] as const)(
        "control: an Admin of %s with its own ids gets the documented status and the other organisation is untouched",
        async (which) => {
          const fresh = await freshTools();
          const { w } = fresh;
          const admin = which === "A" ? w.c.adminA : w.c.adminB;
          const mine = await fresh.org(w.org(which).id);
          const theirs = await fresh.org(w.org(other(which)).id);
          const res = await fresh.call(
            admin,
            entry.request(entry.target?.(w, which), w),
            w.org(which).id,
          );
          expect(res.status, `${key} control in ${which}: ${text(res)}`).toBe(entry.okStatus);
          expect(await fresh.org(w.org(other(which)).id), "the other organisation").toEqual(theirs);
          if (entry.request(entry.target?.(w, which), w).method !== "get") {
            expect(await fresh.org(w.org(which).id), "the organisation of the header").not.toEqual(
              mine,
            );
          }
        },
      );
    });
  }
});
