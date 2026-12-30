import { describe, expect, it } from "vitest";
import {
  ACTIONS,
  ROLES,
  actionsAllowedFor,
  can,
  isAction,
  isRole,
  rolesAllowedFor,
} from "./index.js";

// Independent expected matrix: written out by hand, not derived from the implementation.
// Columns: admin, program_manager, finance, viewer.
const Y = true;
const N = false;
const EXPECTED: Record<string, [boolean, boolean, boolean, boolean]> = {
  "org.view": [Y, Y, Y, Y],
  "org.update": [Y, N, N, N],
  "member.list": [Y, N, N, N],
  "member.invite": [Y, N, N, N],
  "member.change_role": [Y, N, N, N],
  "member.remove": [Y, N, N, N],
  "invitation.list": [Y, N, N, N],
  "invitation.revoke": [Y, N, N, N],
  "reset_link.create": [Y, N, N, N],
  "audit_log.read": [Y, N, N, N],
  "mou.view": [Y, Y, Y, Y],
  "mou.upload": [Y, Y, N, N],
  "mou.review_nonfinancial": [Y, Y, N, N],
  "mou.review_financial": [Y, N, Y, N],
  "mou.approve_nonfinancial": [Y, Y, N, N],
  "mou.approve_financial": [Y, N, Y, N],
  "mou.activate": [Y, Y, N, N],
  "mou.decide_extend_close": [Y, N, N, N],
  "funder.view": [Y, Y, Y, Y],
  "funder.manage": [Y, Y, N, N],
  "project.view": [Y, Y, Y, Y],
  "project.manage": [Y, Y, N, N],
  "finance.view": [Y, Y, Y, N],
  "invoice.manage": [Y, N, Y, N],
  "payment.record": [Y, N, Y, N],
  "payment.reverse": [Y, N, Y, N],
  "writeoff.create": [Y, N, N, N],
  "obligation.view": [Y, Y, Y, Y],
  "obligation.manage": [Y, Y, N, N],
  "alert.view": [Y, Y, Y, Y],
  "recommendation.acknowledge": [Y, Y, N, N],
  "dashboard.view": [Y, Y, Y, Y],
  "report.view": [Y, Y, Y, Y],
  "report.export": [Y, Y, Y, N],
  "search.ask": [Y, Y, Y, Y],
  "privacy.export": [Y, N, N, N],
  "privacy.erase": [Y, N, N, N],
};
const ROLE_ORDER = ["admin", "program_manager", "finance", "viewer"] as const;

const VIEWER_ACTIONS = [
  "dashboard.view",
  "report.view",
  "search.ask",
  "org.view",
  "mou.view",
  "funder.view",
  "project.view",
  "obligation.view",
  "alert.view",
];

const BAD_NAMES = [
  "",
  " ",
  "unknown",
  "ADMIN",
  "Admin ",
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "length",
  "0",
];
const BAD_VALUES: unknown[] = [
  undefined,
  null,
  0,
  1,
  true,
  false,
  {},
  [],
  ["admin"],
  Symbol("x"),
  () => "admin",
  1n,
];

describe("role list", () => {
  it("has the four roles", () => {
    expect([...ROLES]).toEqual(["admin", "program_manager", "finance", "viewer"]);
  });
  it("isRole accepts only those names", () => {
    for (const r of ROLES) expect(isRole(r)).toBe(true);
    for (const x of [...BAD_NAMES, ...BAD_VALUES]) expect(isRole(x)).toBe(false);
  });
});

describe("action list", () => {
  it("has 37 actions with no duplicates", () => {
    expect(ACTIONS).toHaveLength(37);
    expect(new Set(ACTIONS).size).toBe(ACTIONS.length);
  });
  it("matches the expected table exactly", () => {
    expect([...ACTIONS].sort()).toEqual(Object.keys(EXPECTED).sort());
  });
  it("isAction accepts only those names", () => {
    for (const a of ACTIONS) expect(isAction(a)).toBe(true);
    for (const x of [...BAD_NAMES, ...BAD_VALUES]) expect(isAction(x)).toBe(false);
  });
});

describe("can: the whole matrix", () => {
  for (const [action, expected] of Object.entries(EXPECTED)) {
    it(`${action}`, () => {
      ROLE_ORDER.forEach((role, i) => {
        expect(can(role, action), `${role} ${action}`).toBe(expected[i]);
      });
    });
  }
  it("covers 4 x 37 pairs", () => {
    expect(Object.keys(EXPECTED)).toHaveLength(37);
    for (const row of Object.values(EXPECTED)) expect(row).toHaveLength(4);
    expect(ROLE_ORDER).toHaveLength(4);
  });
});

describe("can: anything unknown is denied", () => {
  const knownRoles = [...ROLES];
  const knownActions = [...ACTIONS];
  it("unknown, odd and non-string roles are denied for every action", () => {
    for (const role of [...BAD_NAMES, ...BAD_VALUES]) {
      for (const action of knownActions) expect(can(role, action)).toBe(false);
    }
  });
  it("unknown, odd and non-string actions are denied for every role", () => {
    for (const action of [...BAD_NAMES, ...BAD_VALUES]) {
      for (const role of knownRoles) expect(can(role, action)).toBe(false);
    }
  });
  it("unknown role with unknown action is denied", () => {
    for (const role of BAD_NAMES)
      for (const action of BAD_NAMES) expect(can(role, action)).toBe(false);
  });
  it("does not throw on any input", () => {
    expect(() => can(Object.create(null), Object.create(null))).not.toThrow();
    expect(() => can({ toString: () => "admin" }, { toString: () => "org.view" })).not.toThrow();
    expect(can({ toString: () => "admin" }, { toString: () => "org.view" })).toBe(false);
  });
});

describe("invariants", () => {
  it("admin may do every action", () => {
    for (const a of ACTIONS) expect(can("admin", a)).toBe(true);
  });
  it("viewer may do exactly the read-only actions", () => {
    const allowed = ACTIONS.filter((a) => can("viewer", a));
    expect([...allowed].sort()).toEqual([...VIEWER_ACTIONS].sort());
    expect(allowed).toHaveLength(9);
  });
  it("viewer gets no finance, export or write action (owner decision 2026-12-30)", () => {
    for (const a of ["finance.view", "report.export", "invoice.manage", "payment.record"]) {
      expect(can("viewer", a), a).toBe(false);
    }
  });
  it("each role has the approved number of actions", () => {
    expect(ROLES.map((r) => [r, actionsAllowedFor(r).length])).toEqual([
      ["admin", 37],
      ["program_manager", 19],
      ["finance", 16],
      ["viewer", 9],
    ]);
  });
  it("these groups are admin only", () => {
    const adminOnly = ACTIONS.filter(
      (a) =>
        a === "audit_log.read" ||
        a === "reset_link.create" ||
        a === "writeoff.create" ||
        a.startsWith("member.") ||
        a.startsWith("invitation.") ||
        a.startsWith("privacy."),
    );
    expect(adminOnly.length).toBeGreaterThanOrEqual(10);
    for (const a of adminOnly) expect(rolesAllowedFor(a)).toEqual(["admin"]);
  });
  it("every role has at least one action and no action has an empty role list", () => {
    for (const r of ROLES) expect(actionsAllowedFor(r).length).toBeGreaterThan(0);
    for (const a of ACTIONS) expect(rolesAllowedFor(a).length).toBeGreaterThan(0);
  });
  it("only known roles appear in the matrix, without repeats", () => {
    for (const a of ACTIONS) {
      const list = rolesAllowedFor(a);
      expect(new Set(list).size).toBe(list.length);
      for (const r of list) expect(isRole(r)).toBe(true);
    }
  });
  it("rolesAllowedFor and actionsAllowedFor agree with can", () => {
    for (const r of ROLES) {
      for (const a of ACTIONS) {
        expect(rolesAllowedFor(a).includes(r)).toBe(can(r, a));
        expect(actionsAllowedFor(r).includes(a)).toBe(can(r, a));
      }
    }
  });
  it("financial review and approval are never given to program_manager, non-financial never to finance", () => {
    expect(can("program_manager", "mou.review_financial")).toBe(false);
    expect(can("program_manager", "mou.approve_financial")).toBe(false);
    expect(can("finance", "mou.review_nonfinancial")).toBe(false);
    expect(can("finance", "mou.approve_nonfinancial")).toBe(false);
  });
  it("the matrix cannot be changed at run time", () => {
    expect(Object.isFrozen(ROLES)).toBe(true);
    expect(Object.isFrozen(ACTIONS)).toBe(true);
    expect(() => {
      (rolesAllowedFor("org.update") as Role[]).push("viewer");
    }).toThrow();
    expect(can("viewer", "org.update")).toBe(false);
  });
});

type Role = (typeof ROLES)[number];
