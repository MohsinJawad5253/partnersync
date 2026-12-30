// How audit entries are shown (P1-12 part 2): only keys on the list, each checked against its kind; never the raw records.
import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  auditLogResponseSchema,
  type AuditEntry,
} from "@partnersync/contracts";
import {
  ACTION_FILTER_OPTIONS,
  ENTITY_FILTER_OPTIONS,
  actionLabel,
  actorText,
  auditDetails,
  entityTypeLabel,
} from "./audit-display";

const UUID = "0b9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f60";

function entry(partial: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: UUID,
    action: "member.role_changed",
    entityType: "membership",
    entityId: UUID,
    actorUserId: "user_abc-123",
    before: null,
    after: null,
    createdAt: "2026-03-04T05:06:07.123456Z",
    ...partial,
  };
}

describe("labels", () => {
  it("every action and entity type of the catalogue has a real label (not the fallback)", () => {
    for (const action of AUDIT_ACTIONS) expect(actionLabel(action), action).not.toBe("Other event");
    for (const type of AUDIT_ENTITY_TYPES) expect(entityTypeLabel(type), type).not.toBe("Other");
  });

  it("an unknown action or type gets a neutral label and never echoes the text", () => {
    expect(actionLabel("future.thing")).toBe("Other event");
    expect(actionLabel("__proto__")).toBe("Other event");
    expect(actionLabel("constructor")).toBe("Other event");
    expect(actionLabel("<script>alert(1)</script>")).toBe("Other event");
    expect(entityTypeLabel("mou")).toBe("Other");
    expect(entityTypeLabel("toString")).toBe("Other");
  });

  it("the filter options come from the catalogue of @partnersync/contracts", () => {
    expect(ACTION_FILTER_OPTIONS.map((o) => o.value)).toEqual([...AUDIT_ACTIONS]);
    expect(ENTITY_FILTER_OPTIONS.map((o) => o.value)).toEqual([...AUDIT_ENTITY_TYPES]);
  });
});

describe("auditDetails", () => {
  it("shows the listed keys of before and after with labels and checked values", () => {
    const details = auditDetails(
      entry({
        before: { membership_id: UUID, user_id: "user_abc-123", role: "viewer" },
        after: {
          membership_id: UUID,
          user_id: "user_abc-123",
          role: "finance",
          invitations_revoked: 2,
          reset_links_cancelled_as_creator: 0,
        },
      }),
      "en-GB",
    );
    expect(details).toContainEqual({ side: "before", label: "Role", text: "Viewer" });
    expect(details).toContainEqual({ side: "after", label: "Role", text: "Finance" });
    expect(details).toContainEqual({ side: "after", label: "Invitations revoked", text: "2" });
    expect(details).toContainEqual({ side: "after", label: "Membership id", text: UUID });
    expect(
      details.find((d) => d.label === "Reset links cancelled (made by this person)")?.text,
    ).toBe("0");
  });

  it("shows times in the viewer's locale and reasons in words", () => {
    const details = auditDetails(
      entry({
        action: "reset_link.cancelled",
        entityType: "reset_link",
        after: {
          reset_link_id: UUID,
          cancelled_at: "2026-03-04T05:06:07.000Z",
          reason: "creator_lost_admin",
        },
      }),
      "en-GB",
    );
    expect(details.find((d) => d.label === "Reason")?.text).toBe(
      "Its creator is no longer an Admin",
    );
    const cancelled = details.find((d) => d.label === "Cancelled")?.text ?? "";
    expect(cancelled).toMatch(/2026/);
    expect(cancelled).not.toContain("T05:06");
  });

  it("leaves out unexpected keys and unexpected values: nothing unknown reaches the screen", () => {
    const details = auditDetails(
      entry({
        after: {
          role: "admin",
          email: "person@example.test",
          note: "<script>alert(1)</script>",
          password: "hunter2",
          token: "t".repeat(40),
          user_id: "javascript:alert(1)",
          membership_id: "not-a-uuid",
          invitations_revoked: -1,
          reset_links_cancelled: 1.5,
          reason: "because I said so",
          expires_at: "yesterday",
          used_at: "2026-13-45T99:99:99Z",
          invitation_id: null,
          organization_id: true,
          created_by_user_id: "a".repeat(201),
        },
      }),
    );
    // Only the one good value remains.
    expect(details).toEqual([{ side: "after", label: "Role", text: "Admin" }]);
    const text = JSON.stringify(details);
    for (const bad of ["person@example.test", "script", "hunter2", "javascript", "because"]) {
      expect(text).not.toContain(bad);
    }
  });

  it("a role that is not one of the four is left out", () => {
    expect(auditDetails(entry({ after: { role: "owner" } }))).toEqual([]);
    expect(auditDetails(entry({ after: { role: 1 } }))).toEqual([]);
  });

  it("keys that look like properties of Object are not treated as keys", () => {
    expect(
      auditDetails(entry({ after: { __proto__: "x", constructor: "y", toString: "z" } as never })),
    ).toEqual([]);
  });

  it("null before and after give nothing", () => {
    expect(auditDetails(entry())).toEqual([]);
  });

  it("never prints the raw records", () => {
    const record = { role: "admin", surprise: "SURPRISE-VALUE" };
    const details = auditDetails(entry({ before: record, after: record }));
    expect(details.map((d) => d.text)).toEqual(["Admin", "Admin"]);
    expect(JSON.stringify(details)).not.toContain("SURPRISE");
    expect(JSON.stringify(details)).not.toContain("surprise");
  });

  it("works on an entry that went through the contract schema", () => {
    const parsed = auditLogResponseSchema.parse({
      items: [
        {
          id: UUID,
          action: "member.removed",
          entityType: "membership",
          entityId: UUID,
          actorUserId: null,
          before: { membership_id: UUID, user_id: "u1", role: "viewer" },
          after: { invitations_revoked: 0 },
          createdAt: "2026-03-04T05:06:07.123456Z",
        },
      ],
      nextCursor: null,
    });
    expect(auditDetails(parsed.items[0] as AuditEntry).length).toBe(4);
  });
});

describe("actorText", () => {
  it("System for no actor, the id for a plain id, Unknown for anything odd", () => {
    expect(actorText(null)).toBe("System");
    expect(actorText("user_abc-123")).toBe("user_abc-123");
    expect(actorText("a b")).toBe("Unknown");
    expect(actorText("<img src=x>")).toBe("Unknown");
    expect(actorText("")).toBe("Unknown");
  });
});
