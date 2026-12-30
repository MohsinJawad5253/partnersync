// The declarations of the P1-07 routes: auth mode and permission, against the permission matrix, without a database.
import {
  ERROR_STATUS,
  ROLE_NAMES,
  changeRoleBodySchema,
  userIdParamSchema,
} from "@partnersync/contracts";
import { can, ROLES } from "@partnersync/domain";
import { describe, expect, it } from "vitest";
import { appRoutes } from "./index.js";

const declared = (method: string, path: string) =>
  appRoutes.find((r) => r.method === method && r.path === path);

describe("identity route declarations (P1-07)", () => {
  it.each([
    ["get", "/v1/me", "session", undefined],
    ["get", "/v1/organizations", "session", undefined],
    ["get", "/v1/organization", "org", "org.view"],
    ["get", "/v1/members", "org", "member.list"],
    ["patch", "/v1/members/:userId", "org", "member.change_role"],
    ["delete", "/v1/members/:userId", "org", "member.remove"],
  ] as const)("%s %s is declared as %s with permission %s", (method, path, auth, permission) => {
    const route = declared(method, path);
    expect(route?.auth).toBe(auth);
    expect(route?.permission).toBe(permission);
  });

  it("the three member routes are for the Admin only, and org.view for everyone (the matrix)", () => {
    for (const action of ["member.list", "member.change_role", "member.remove"] as const) {
      expect(ROLES.filter((r) => can(r, action))).toEqual(["admin"]);
    }
    expect(ROLES.filter((r) => can(r, "org.view"))).toEqual([...ROLES]);
  });

  it("the contracts list the same four roles as the domain package", () => {
    expect([...ROLE_NAMES]).toEqual([...ROLES]);
  });

  it("last_admin is a 409", () => {
    expect(ERROR_STATUS.last_admin).toBe(409);
  });

  it("the path and body schemas accept the intended input and nothing else", () => {
    expect(userIdParamSchema.safeParse({ userId: "abc_DEF-123" }).success).toBe(true);
    for (const userId of ["", "a/b", "a.b", "a b", "x".repeat(201), "é"]) {
      expect(userIdParamSchema.safeParse({ userId }).success, userId).toBe(false);
    }
    expect(userIdParamSchema.safeParse({ userId: "x".repeat(200) }).success).toBe(true);
    expect(changeRoleBodySchema.safeParse({ role: "finance" }).success).toBe(true);
    expect(changeRoleBodySchema.safeParse({ role: "owner" }).success).toBe(false);
    expect(changeRoleBodySchema.safeParse({ role: "admin", organizationId: "x" }).success).toBe(
      false,
    );
  });
});
