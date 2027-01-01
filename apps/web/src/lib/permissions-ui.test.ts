// What to show each role (P1-12 part 2), checked against docs/permission-matrix.md: the document is parsed here and
// every page and button of the web app is compared with its row. The page helper adds no rule of its own.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROLES, type Action, type Role } from "@partnersync/domain";
import {
  APP_PAGES,
  ORG_PATHS,
  canChangeRole,
  canCreateResetLink,
  canInvite,
  canRemoveMember,
  canRevokeInvitation,
  visiblePages,
} from "./permissions-ui";

const DOC = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "docs",
  "permission-matrix.md",
);

/** `{ "member.list": { admin: true, ... } }` from the generated table in the document. */
function readMatrix(): Record<string, Record<Role, boolean>> {
  const text = readFileSync(DOC, "utf8");
  const start = text.indexOf("<!-- permission-matrix:start");
  const end = text.indexOf("<!-- permission-matrix:end");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const matrix: Record<string, Record<Role, boolean>> = {};
  for (const line of text.slice(start, end).split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const action = /^`([a-z_.]+)`$/.exec(cells[1] ?? "")?.[1];
    if (action === undefined) continue;
    const row = {} as Record<Role, boolean>;
    ROLES.forEach((role, index) => {
      const cell = cells[2 + index];
      expect(cell === "yes" || cell === "no", `${action} ${role}: ${cell}`).toBe(true);
      row[role] = cell === "yes";
    });
    matrix[action] = row;
  }
  return matrix;
}

const matrix = readMatrix();
const allowed = (action: Action, role: Role) => matrix[action]?.[role] === true;

describe("docs/permission-matrix.md as the reference", () => {
  it("lists the actions the web app uses", () => {
    for (const action of [
      "org.view",
      "member.list",
      "member.invite",
      "member.change_role",
      "member.remove",
      "invitation.list",
      "invitation.revoke",
      "reset_link.create",
      "audit_log.read",
    ]) {
      expect(matrix[action], action).toBeDefined();
    }
  });
});

describe("the navigation", () => {
  it.each(ROLES)("%s sees exactly the pages the matrix allows (and the overview)", (role) => {
    const shown = visiblePages(role).map((page) => page.id);
    const expected = APP_PAGES.filter(
      (page) => page.id === "overview" || allowed(page.action, role),
    ).map((page) => page.id);
    expect(shown).toEqual(expected);
  });

  it("every page is mapped to an action the matrix lists", () => {
    for (const page of APP_PAGES) expect(matrix[page.action], page.id).toBeDefined();
  });

  it("an Admin sees all four pages; the other roles see the overview only", () => {
    expect(visiblePages("admin").map((p) => p.id)).toEqual([
      "overview",
      "members",
      "invitations",
      "audit-log",
    ]);
    for (const role of ["program_manager", "finance", "viewer"] as const) {
      expect(visiblePages(role).map((p) => p.id)).toEqual(["overview"]);
    }
  });

  it("an unknown or missing role (not loaded yet, or tampered) sees the overview only", () => {
    for (const role of [undefined, null, "", "owner", "__proto__", "constructor", 7]) {
      expect(visiblePages(role).map((p) => p.id)).toEqual(["overview"]);
    }
  });

  it("the routes that need an organisation are the pages of the navigation, and not /orgs", () => {
    expect(ORG_PATHS).toEqual(["/overview", "/members", "/invitations", "/audit-log"]);
    expect(ORG_PATHS).not.toContain("/orgs");
  });
});

describe("the buttons", () => {
  const cases: [string, (role: unknown) => boolean, Action][] = [
    ["change role", canChangeRole, "member.change_role"],
    ["remove a member", canRemoveMember, "member.remove"],
    ["create a reset link", canCreateResetLink, "reset_link.create"],
    ["invite", canInvite, "member.invite"],
    ["revoke an invitation", canRevokeInvitation, "invitation.revoke"],
  ];
  for (const [name, helper, action] of cases) {
    it.each(ROLES)(`${name}: %s as the matrix says`, (role) => {
      expect(helper(role)).toBe(allowed(action, role));
    });
    it(`${name}: nobody with an unknown role`, () => {
      expect(helper(undefined)).toBe(false);
      expect(helper("superuser")).toBe(false);
    });
  }
});
