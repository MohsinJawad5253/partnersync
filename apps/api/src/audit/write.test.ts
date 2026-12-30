// writeAudit and the catalogue, without a database (a fake transaction handle). The database side (rollback together with
// the change, row-level security, append-only) is in audit-log.db.test.ts.
import { AUDIT_ACTIONS, AUDIT_ACTION_ENTITY } from "@partnersync/contracts";
import type { Tx } from "@partnersync/db";
import { describe, expect, it } from "vitest";
import { AUDIT_ALLOWLIST } from "./catalogue.js";
import { validateAuditEvent, writeAudit, type AuditEvent } from "./write.js";

const ORG = "11111111-1111-4111-8111-111111111111";
const ENTITY = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
// A Better Auth style user id: 32 characters of letters and digits, so longer than the "long token" limit.
const USER = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";
const ctx = { actorUserId: USER, organizationId: ORG };

interface Call {
  text: string;
  values: readonly unknown[];
}

function fakeTx(options: { fail?: Error; empty?: boolean } = {}): { tx: Tx; calls: Call[] } {
  const calls: Call[] = [];
  const tx: Tx = {
    query: (async (text: string, values: readonly unknown[] = []) => {
      calls.push({ text, values });
      if (options.fail) throw options.fail;
      return { rows: options.empty ? [] : [{ id: OTHER }], rowCount: 1 };
    }) as Tx["query"],
  };
  return { tx, calls };
}

const roleChange: AuditEvent = {
  action: "member.role_changed",
  entityType: "membership",
  entityId: ENTITY,
  before: { membership_id: ENTITY, user_id: USER, role: "viewer" },
  after: { membership_id: ENTITY, user_id: USER, role: "finance" },
};

describe("the catalogue", () => {
  it("every action has an allowlist entry and an entity type, and nothing else is listed", () => {
    expect(Object.keys(AUDIT_ALLOWLIST).sort()).toEqual([...AUDIT_ACTIONS].sort());
    expect(Object.keys(AUDIT_ACTION_ENTITY).sort()).toEqual([...AUDIT_ACTIONS].sort());
  });

  it("keeps the exact action names the SQL functions of migration 0004 write", () => {
    for (const written of ["organization.created", "member.added", "invitation.accepted"]) {
      expect(AUDIT_ACTIONS).toContain(written);
    }
    expect(AUDIT_ACTION_ENTITY["organization.created"]).toBe("organization");
    expect(AUDIT_ACTION_ENTITY["member.added"]).toBe("membership");
    expect(AUDIT_ACTION_ENTITY["invitation.accepted"]).toBe("invitation");
  });

  it("covers the identity events the tasks name", () => {
    expect([...AUDIT_ACTIONS].sort()).toEqual(
      [
        "invitation.accepted",
        "invitation.created",
        "invitation.revoked",
        "invitation.revoked_creator_lost_admin",
        "member.added",
        "member.removed",
        "member.role_changed",
        "organization.created",
        "reset_link.cancelled",
        "reset_link.claimed",
        "reset_link.created",
        "reset_link.failed",
        "reset_link.used",
      ].sort(),
    );
  });

  it("no allowlisted key looks personal or secret, and no kind is free text", () => {
    const personal = /email|name|token|password|secret|cookie|hash|authorization|phone/i;
    for (const shape of Object.values(AUDIT_ALLOWLIST)) {
      for (const part of [shape.before, shape.after]) {
        for (const [key, kind] of Object.entries(part)) {
          expect(key).not.toMatch(personal);
          expect(["uuid", "userId", "enum", "timestamp", "count", "flag"]).toContain(kind.kind);
        }
      }
    }
  });

  it("an event with every allowed key and a valid value of its kind passes, for every action", () => {
    const sample = {
      uuid: ENTITY,
      userId: USER,
      timestamp: "2026-12-30T10:00:00.123456Z",
      count: 2,
      flag: true,
    } as const;
    for (const action of AUDIT_ACTIONS) {
      const shape = AUDIT_ALLOWLIST[action];
      const fill = (part: typeof shape.before) =>
        Object.fromEntries(
          Object.entries(part).map(([key, kind]) => [
            key,
            kind.kind === "enum" ? (kind.values[0] ?? "") : sample[kind.kind],
          ]),
        );
      const event = {
        action,
        entityType: AUDIT_ACTION_ENTITY[action],
        entityId: ENTITY,
        before: fill(shape.before),
        after: fill(shape.after),
      } as AuditEvent;
      expect(() => validateAuditEvent(event), action).not.toThrow();
    }
  });
});

describe("writeAudit: who and where", () => {
  it("takes the actor and the organisation from the context only, and runs one insert", async () => {
    const { tx, calls } = fakeTx();
    const id = await writeAudit(tx, ctx, roleChange);
    expect(id).toBe(OTHER);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/insert into ps_app\.audit_log/);
    expect(calls[0]?.values.slice(0, 5)).toEqual([
      ORG,
      USER,
      "member.role_changed",
      "membership",
      ENTITY,
    ]);
    expect(JSON.parse(String(calls[0]?.values[5]))).toEqual(roleChange.before);
    expect(JSON.parse(String(calls[0]?.values[6]))).toEqual(roleChange.after);
  });

  it("stores null for a missing before or after", async () => {
    const { tx, calls } = fakeTx();
    await writeAudit(tx, ctx, { ...roleChange, before: null } as AuditEvent);
    await writeAudit(tx, ctx, {
      action: "invitation.created",
      entityType: "invitation",
      entityId: ENTITY,
    });
    expect(calls[0]?.values[5]).toBeNull();
    expect(calls[1]?.values.slice(5)).toEqual([null, null]);
  });

  it("the event has no actor or organisation field (type test)", async () => {
    const { tx } = fakeTx();
    await writeAudit(tx, ctx, {
      ...roleChange,
      // @ts-expect-error the actor comes from the context object only
      actorUserId: "someone-else",
    });
    await writeAudit(tx, ctx, {
      ...roleChange,
      // @ts-expect-error the organisation comes from the context object only
      organizationId: OTHER,
    });
    // At run time too, the extra fields change nothing that is stored.
    const { tx: tx2, calls } = fakeTx();
    await writeAudit(tx2, ctx, {
      ...roleChange,
      actorUserId: "someone-else",
      organizationId: OTHER,
    } as AuditEvent);
    expect(calls[0]?.values.slice(0, 2)).toEqual([ORG, USER]);
  });

  it("the entity type must belong to the action (type test and runtime)", async () => {
    const { tx, calls } = fakeTx();
    await expect(
      // @ts-expect-error member.removed is about a membership, not an invitation
      writeAudit(tx, ctx, {
        action: "member.removed",
        entityType: "invitation",
        entityId: ENTITY,
      }),
    ).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("refuses a context without a valid actor or organisation, before any SQL", async () => {
    const { tx, calls } = fakeTx();
    await expect(
      writeAudit(tx, { actorUserId: "", organizationId: ORG }, roleChange),
    ).rejects.toThrow(TypeError);
    await expect(
      writeAudit(tx, { actorUserId: "a@b.test", organizationId: ORG }, roleChange),
    ).rejects.toThrow(TypeError);
    await expect(
      writeAudit(tx, { actorUserId: USER, organizationId: "not-a-uuid" }, roleChange),
    ).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("does not swallow a failed insert: the error reaches the caller so the transaction rolls back", async () => {
    const failure = new Error("insert failed");
    const { tx } = fakeTx({ fail: failure });
    await expect(writeAudit(tx, ctx, roleChange)).rejects.toBe(failure);
  });

  it("fails when the insert returns no row", async () => {
    const { tx } = fakeTx({ empty: true });
    await expect(writeAudit(tx, ctx, roleChange)).rejects.toThrow(/no row/);
  });
});

describe("writeAudit: the personal-data rule", () => {
  const reject = async (event: unknown, pattern: RegExp) => {
    const { tx, calls } = fakeTx();
    await expect(writeAudit(tx, ctx, event as AuditEvent)).rejects.toThrow(pattern);
    await expect(writeAudit(tx, ctx, event as AuditEvent)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0); // never reaches the database
  };
  const withAfter = (after: Record<string, unknown>) => ({ ...roleChange, after });

  it("refuses a key that is not on the allowlist of the action", async () => {
    await reject(withAfter({ role: "finance", note: "x" }), /after key note is not allowed/);
    await reject(withAfter({ invitation_id: ENTITY }), /not allowed/); // allowed elsewhere, not for this action
    await reject({ ...roleChange, before: { reset_link_id: ENTITY } }, /not allowed/);
  });

  it.each([
    "email",
    "invited_email",
    "name",
    "display_name",
    "token",
    "token_hash",
    "password",
    "secret",
    "cookie",
    "hash",
    "authorization",
    "phone",
    "Phone_Number",
  ])("refuses the key %s as personal or secret", async (key) => {
    await reject(withAfter({ [key]: "x" }), /looks personal or secret/);
  });

  it("refuses an email address as a value, in any allowed key", async () => {
    await reject(withAfter({ role: "ann@example.test" }), /looks like an email/);
    await reject(withAfter({ user_id: "ann@example.test" }), /looks like an email/);
    await reject(withAfter({ role: "x ann@example.test y" }), /looks like an email/);
  });

  it("refuses a long token-like value where a short fixed one is expected", async () => {
    const token = "dGhpcyBpcyBhIGZha2UgdG9rZW4gb2YgNDMgY2hhcnM";
    await reject(withAfter({ role: token }), /looks like a token/);
    await reject(withAfter({ role: "a".repeat(32) }), /looks like a token/);
    await reject(
      {
        action: "reset_link.cancelled",
        entityType: "reset_link",
        entityId: ENTITY,
        after: { reason: token },
      },
      /looks like a token/,
    );
  });

  it("refuses values of the wrong kind, nested values and prototype tricks", async () => {
    await reject(withAfter({ role: "superuser" }), /role must be enum/);
    await reject(withAfter({ membership_id: "42" }), /membership_id must be uuid/);
    await reject(withAfter({ user_id: "has space" }), /user_id must be userId/);
    await reject(
      {
        action: "invitation.created",
        entityType: "invitation",
        entityId: ENTITY,
        after: { expires_at: "tomorrow" },
      },
      /expires_at must be timestamp/,
    );
    await reject(
      {
        action: "invitation.created",
        entityType: "invitation",
        entityId: ENTITY,
        after: { expires_at: "2026-02-31T10:00:00Z" },
      },
      /expires_at must be timestamp/,
    );
    await reject(
      {
        action: "member.removed",
        entityType: "membership",
        entityId: ENTITY,
        after: { invitations_revoked: -1 },
      },
      /must be count/,
    );
    await reject(
      {
        action: "member.removed",
        entityType: "membership",
        entityId: ENTITY,
        after: { invitations_revoked: 1.5 },
      },
      /must be count/,
    );
    await reject(withAfter({ role: { nested: "viewer" } }), /role must be enum/);
    await reject(withAfter({ role: undefined }), /role must be enum/);
    await reject({ ...roleChange, after: ["viewer"] }, /plain object/);
    await reject({ ...roleChange, after: "viewer" }, /plain object/);
    await reject(
      withAfter(JSON.parse('{"__proto__": 1}') as Record<string, unknown>),
      /not allowed/,
    );
  });

  it("refuses an unknown action, a bad entity id and an entity type that does not match", async () => {
    await reject({ ...roleChange, action: "member.exploded" }, /not in the catalogue/);
    await reject({ ...roleChange, action: "toString" }, /not in the catalogue/);
    await reject({ ...roleChange, entityId: "not-a-uuid" }, /entityId must be a UUID/);
    await reject({ ...roleChange, entityType: "organization" }, /entityType must be membership/);
  });

  it("an error message never repeats a value or an odd key", async () => {
    const secretValue = "S3cr3tValueThatMustNeverBeLogged1234567890";
    const email = "private.person@example.test";
    const messages: string[] = [];
    const capture = async (event: unknown) => {
      const { tx } = fakeTx();
      try {
        await writeAudit(tx, ctx, event as AuditEvent);
      } catch (error) {
        messages.push(String((error as Error).message));
      }
    };
    await capture(withAfter({ role: secretValue }));
    await capture(withAfter({ role: email }));
    await capture(withAfter({ [email]: "x" }));
    await capture(withAfter({ "weird key with spaces": secretValue }));
    expect(messages).toHaveLength(4);
    for (const message of messages) {
      expect(message).not.toContain(secretValue);
      expect(message).not.toContain(email);
      expect(message).not.toContain("spaces");
    }
  });

  it("accepts null values and Better Auth style user ids (long, but not tokens)", () => {
    expect(() =>
      validateAuditEvent({
        ...roleChange,
        before: null,
        after: { membership_id: ENTITY, user_id: USER, role: null },
      } as AuditEvent),
    ).not.toThrow();
  });
});
