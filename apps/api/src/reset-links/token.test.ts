// The composite reset-link token (P1-09): strict shape, hashing and constant-time comparison. No database.
import { describe, expect, it } from "vitest";
import {
  formatResetToken,
  hashesEqual,
  hashSecret,
  parseResetToken,
  SECRET_PATTERN,
} from "./token.js";

const ORG = "aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb";
const LINK = "cccccccc-2222-4222-8222-dddddddddddd";
const SECRET = "AbCdEfGhIjKlMnOpQrStUvWx"; // 24 characters, the shape Better Auth issues

describe("parseResetToken", () => {
  it("round-trips a token made by formatResetToken", () => {
    const token = formatResetToken(ORG, LINK, SECRET);
    expect(token).toBe(`${ORG}.${LINK}.${SECRET}`);
    expect(parseResetToken(token)).toEqual({ organizationId: ORG, linkId: LINK, secret: SECRET });
  });

  it.each([
    ["empty", ""],
    ["no dots", "abc"],
    ["two parts", `${ORG}.${LINK}`],
    ["four parts", `${ORG}.${LINK}.${SECRET}.x`],
    ["secret too short", `${ORG}.${LINK}.short`],
    ["secret too long", `${ORG}.${LINK}.${"a".repeat(129)}`],
    ["secret with a dot", `${ORG}.${LINK}.${SECRET}.${SECRET}`],
    ["secret with a space", `${ORG}.${LINK}.${SECRET} `],
    ["leading space", ` ${ORG}.${LINK}.${SECRET}`],
    ["newline", `${ORG}.${LINK}.${SECRET}\n`],
    ["upper-case uuid", `${ORG.toUpperCase()}.${LINK}.${SECRET}`],
    ["organisation not a uuid", `not-a-uuid.${LINK}.${SECRET}`],
    ["link not a uuid", `${ORG}.not-a-uuid.${SECRET}`],
    ["uuid without dashes", `${ORG.replaceAll("-", "")}.${LINK}.${SECRET}`],
    ["sql in the secret", `${ORG}.${LINK}.' or '1'='1' --`],
    ["unicode secret", `${ORG}.${LINK}.${"é".repeat(24)}`],
  ])("refuses %s", (_name, value) => {
    expect(parseResetToken(value)).toBeNull();
  });

  it("accepts the URL-safe alphabet in the secret", () => {
    const secret = "a_b-c0123456789XYZ_-";
    expect(SECRET_PATTERN.test(secret)).toBe(true);
    expect(parseResetToken(`${ORG}.${LINK}.${secret}`)?.secret).toBe(secret);
  });
});

describe("hashing", () => {
  it("is SHA-256 of the secret: 32 bytes, stable, different for different secrets", () => {
    const a = hashSecret(SECRET);
    expect(a).toHaveLength(32);
    expect(a.toString("hex")).toBe(hashSecret(SECRET).toString("hex"));
    expect(hashSecret(`${SECRET}x`).equals(a)).toBe(false);
    // Known answer (SHA-256 of the ASCII text "abc").
    expect(hashSecret("abc").toString("hex")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("hashesEqual is true only for equal 32-byte values, and false (not an error) for another length", () => {
    expect(hashesEqual(hashSecret("a"), hashSecret("a"))).toBe(true);
    expect(hashesEqual(hashSecret("a"), hashSecret("b"))).toBe(false);
    expect(hashesEqual(hashSecret("a"), Buffer.alloc(31))).toBe(false);
    expect(hashesEqual(Buffer.alloc(0), Buffer.alloc(32))).toBe(false);
  });
});
