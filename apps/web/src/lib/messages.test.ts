import { describe, expect, it } from "vitest";
import { ApiCallError } from "./api";
import { acceptFailure } from "./invite-messages";
import { errorKind, genericErrorMessage, retryText } from "./messages";

const failure = (status: number, code: string, retryAfter: number | null = null) =>
  new ApiCallError({ status, code, message: "SERVER-TEXT-MUST-NOT-APPEAR", retryAfter });

describe("errorKind and genericErrorMessage", () => {
  it.each([
    [0, "network", "network"],
    [429, "rate_limited", "rate_limited"],
    [401, "unauthenticated", "unauthenticated"],
    [403, "forbidden", "forbidden"],
    [404, "not_found", "not_found"],
    [400, "validation_failed", "validation"],
    [413, "payload_too_large", "validation"],
    [409, "last_admin", "conflict"],
    [410, "invitation_expired", "conflict"],
    [500, "internal", "server"],
    [502, "internal", "server"],
    [418, "teapot", "other"],
  ])("%i %s is %s", (status, code, kind) => {
    expect(errorKind(failure(status, code))).toBe(kind);
  });

  it("a thing that is not an API error is other", () => {
    expect(errorKind(new Error("x"))).toBe("other");
    expect(genericErrorMessage(new Error("x"))).toBe("Something went wrong. Try again.");
  });

  it("every message is fixed text: nothing the server wrote is repeated", () => {
    for (const status of [0, 401, 403, 404, 400, 409, 429, 500, 418]) {
      expect(genericErrorMessage(failure(status, "x"))).not.toContain("SERVER-TEXT");
    }
  });

  it("a 429 says how long to wait, from Retry-After", () => {
    expect(genericErrorMessage(failure(429, "rate_limited", 30))).toBe(
      "Too many attempts. Try again in 30 seconds.",
    );
  });
});

describe("retryText", () => {
  it("seconds, one second, minutes and unknown", () => {
    expect(retryText(1)).toContain("1 second.");
    expect(retryText(0)).toContain("1 second.");
    expect(retryText(45)).toContain("45 seconds");
    expect(retryText(600)).toContain("10 minutes");
    expect(retryText(null)).toContain("Wait a little");
  });
});

describe("acceptFailure: every answer of POST /v1/invitations/accept has its own sentence", () => {
  const cases: [number, string, RegExp, boolean][] = [
    [403, "invitation_email_mismatch", /different email address/, false],
    [409, "already_member", /already a member/, true],
    [409, "invitation_used", /already been used/, true],
    [410, "invitation_expired", /expired/, true],
    [410, "invitation_revoked", /withdrawn/, true],
    [404, "not_found", /not valid/, true],
    [429, "rate_limited", /Try again in 12 seconds/, false],
    [500, "internal", /went wrong on the server/, false],
    [0, "network", /could not be reached/, false],
  ];

  it.each(cases)("%i %s", (status, code, text, terminal) => {
    const result = acceptFailure(failure(status, code, 12));
    expect(result.message).toMatch(text);
    expect(result.terminal).toBe(terminal);
    expect(result.message).not.toContain("SERVER-TEXT");
  });
});
