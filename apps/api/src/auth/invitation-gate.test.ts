import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createInvitationCheck, hashInvitationToken, maskEmail } from "./invitation-gate.js";

describe("maskEmail (the masking of ps_identity.preview_invitation, compared in lower case)", () => {
  it.each([
    ["ann@example.test", "a***@example.test"],
    ["Ann@Example.TEST", "a***@example.test"],
    ["a@b.test", "a***@b.test"],
    ["ann+tag@sub.example.test", "a***@sub.example.test"],
    ["élan@example.test", "é***@example.test"],
  ])("%s -> %s", (email, masked) => {
    expect(maskEmail(email)).toBe(masked);
  });

  it("returns an empty string (never a match) when there is no usable @", () => {
    expect(maskEmail("")).toBe("");
    expect(maskEmail("no-at-sign")).toBe("");
    expect(maskEmail("@example.test")).toBe("");
  });
});

describe("hashInvitationToken", () => {
  it("is the SHA-256 of the token text", () => {
    expect(hashInvitationToken("abc").toString("hex")).toBe(
      createHash("sha256").update("abc").digest("hex"),
    );
  });
});

describe("createInvitationCheck", () => {
  const dbReturning = (masked: string | null) => ({
    query: vi.fn(async () => ({
      rows: masked === null ? [] : [{ masked_email: masked }],
      rowCount: masked === null ? 0 : 1,
    })),
  });

  it("asks preview_invitation with the HASH of the token, never the token", async () => {
    const db = dbReturning("a***@example.test");
    const check = createInvitationCheck(db as never);
    await check("secret-token-value", "ann@example.test");
    const call = db.query.mock.calls[0] as unknown as [string, [Buffer]];
    expect(call[0]).toContain("ps_identity.preview_invitation($1)");
    expect(call[1][0]).toEqual(hashInvitationToken("secret-token-value"));
    expect(JSON.stringify(call)).not.toContain("secret-token-value");
  });

  it("accepts a valid invitation whose masked email equals the signer's (case-insensitive)", async () => {
    const check = createInvitationCheck(dbReturning("A***@Example.Test") as never);
    expect(await check("t", "ann@example.test")).toBe(true);
    expect(await check("t", "ANN@EXAMPLE.TEST")).toBe(true);
  });

  it("refuses a different first character or domain", async () => {
    const check = createInvitationCheck(dbReturning("a***@example.test") as never);
    expect(await check("t", "bob@example.test")).toBe(false);
    expect(await check("t", "ann@other.test")).toBe(false);
  });

  it("refuses when the database has no valid invitation (unknown, expired, revoked or used)", async () => {
    expect(await createInvitationCheck(dbReturning(null) as never)("t", "ann@example.test")).toBe(
      false,
    );
  });

  it("refuses without asking the database when the token is missing, empty or absurdly long", async () => {
    const db = dbReturning("a***@example.test");
    const check = createInvitationCheck(db as never);
    expect(await check(null, "ann@example.test")).toBe(false);
    expect(await check("", "ann@example.test")).toBe(false);
    expect(await check("x".repeat(257), "ann@example.test")).toBe(false);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("refuses an email it cannot mask", async () => {
    const check = createInvitationCheck(dbReturning("a***@example.test") as never);
    expect(await check("t", "no-at-sign")).toBe(false);
  });
});
