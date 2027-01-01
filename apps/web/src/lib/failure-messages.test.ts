// What the organisation pages say for every failure they handle (P1-12 part 2). Fixed sentences; the text the server sent
// is never repeated.
import { describe, expect, it } from "vitest";
import { ApiCallError } from "./api";
import { describeActionFailure, describeLoadFailure, type ActionKind } from "./failure-messages";

const SERVER_TEXT = "SERVER-TEXT-MUST-NOT-APPEAR";
const failure = (status: number, code: string, retryAfter: number | null = null) =>
  new ApiCallError({ status, code, message: SERVER_TEXT, retryAfter });

describe("describeLoadFailure", () => {
  it("network failure: says the server could not be reached", () => {
    expect(describeLoadFailure(failure(0, "network"))).toMatchObject({
      kind: "network",
      message: expect.stringContaining("could not be reached"),
    });
  });

  it("403: no permission, in plain words, with no retry advice", () => {
    const result = describeLoadFailure(failure(403, "forbidden"));
    expect(result.kind).toBe("forbidden");
    expect(result.message).toMatch(/do not have permission/);
  });

  it("404: the organisation was not found, or the person is not a member (the picker is shown)", () => {
    const result = describeLoadFailure(failure(404, "not_found"));
    expect(result.kind).toBe("not-found");
    expect(result.message).toMatch(/not found, or you are not a member/);
  });

  it("429: says how long to wait, from Retry-After", () => {
    expect(describeLoadFailure(failure(429, "rate_limited", 30))).toEqual({
      kind: "rate-limited",
      message: "Too many attempts. Try again in 30 seconds.",
      retryAfter: 30,
    });
    expect(describeLoadFailure(failure(429, "rate_limited"))).toMatchObject({
      kind: "rate-limited",
      retryAfter: null,
    });
  });

  it.each([
    [500, "internal"],
    [502, "internal"],
    [400, "validation_failed"],
    [418, "teapot"],
  ])("%i %s: a plain error with a retry", (status, code) => {
    const result = describeLoadFailure(failure(status, code));
    expect(result.kind).toBe("error");
    expect(result.message).not.toContain(SERVER_TEXT);
  });

  it("something that is not an API error is a plain error", () => {
    expect(describeLoadFailure(new Error(SERVER_TEXT))).toEqual({
      kind: "error",
      message: "Something went wrong. Try again.",
    });
  });

  it("never repeats what the server wrote", () => {
    for (const status of [0, 400, 401, 403, 404, 409, 429, 500]) {
      expect(describeLoadFailure(failure(status, "x")).message).not.toContain(SERVER_TEXT);
    }
  });
});

describe("describeActionFailure", () => {
  const ACTIONS: ActionKind[] = [
    "change-role",
    "remove-member",
    "create-reset-link",
    "create-invitation",
    "revoke-invitation",
  ];

  it("409 last_admin: the specific message, no refresh (the list is still right)", () => {
    for (const action of ["change-role", "remove-member"] as const) {
      const result = describeActionFailure(failure(409, "last_admin"), action);
      expect(result.message).toMatch(/without an Admin/);
      expect(result.message).toMatch(/another person an Admin first/);
      expect(result).toMatchObject({ refresh: false, refreshRole: false });
    }
  });

  it("409 reset_not_allowed: one fixed sentence that does not guess why", () => {
    const result = describeActionFailure(failure(409, "reset_not_allowed"), "create-reset-link");
    expect(result.message).toBe("A reset link cannot be created for this person.");
    expect(result.message).not.toMatch(/another organi[sz]ation|yourself|several|because/i);
    expect(result.refresh).toBe(false);
  });

  it("409 invitation_not_pending: says it can no longer be revoked and refreshes the list", () => {
    const result = describeActionFailure(
      failure(409, "invitation_not_pending"),
      "revoke-invitation",
    );
    expect(result.message).toMatch(/can no longer be revoked/);
    expect(result.refresh).toBe(true);
  });

  it("403: no permission, the role is asked for again and the list is refreshed", () => {
    for (const action of ACTIONS) {
      const result = describeActionFailure(failure(403, "forbidden"), action);
      expect(result.message).toMatch(/do not have permission/);
      expect(result).toMatchObject({ refresh: true, refreshRole: true });
    }
  });

  it("404: the person or the invitation is gone; the list is refreshed", () => {
    expect(describeActionFailure(failure(404, "not_found"), "remove-member")).toMatchObject({
      message: expect.stringContaining("no longer a member"),
      refresh: true,
    });
    expect(describeActionFailure(failure(404, "not_found"), "change-role").message).toMatch(
      /no longer a member/,
    );
    expect(describeActionFailure(failure(404, "not_found"), "create-reset-link").message).toMatch(
      /no longer a member/,
    );
    expect(describeActionFailure(failure(404, "not_found"), "revoke-invitation").message).toMatch(
      /invitation no longer exists/,
    );
    expect(describeActionFailure(failure(404, "not_found"), "create-invitation").message).toMatch(
      /not found, or you are not a member/,
    );
  });

  it("400: an invitation says to check the email and role; other actions say to reload", () => {
    expect(
      describeActionFailure(failure(400, "validation_failed"), "create-invitation").message,
    ).toMatch(/email address or role/);
    expect(describeActionFailure(failure(400, "validation_failed"), "change-role").message).toMatch(
      /Reload the page/,
    );
  });

  it("429: says how long to wait", () => {
    for (const action of ACTIONS) {
      expect(describeActionFailure(failure(429, "rate_limited", 12), action).message).toBe(
        "Too many attempts. Try again in 12 seconds.",
      );
    }
  });

  it("network, server errors and the unexpected: a plain sentence, no server text, no refresh", () => {
    for (const [status, code] of [
      [0, "network"],
      [500, "internal"],
      [502, "internal"],
      [418, "teapot"],
    ] as const) {
      const result = describeActionFailure(failure(status, code), "remove-member");
      expect(result.message).not.toContain(SERVER_TEXT);
      expect(result.refresh).toBe(false);
    }
    expect(describeActionFailure(failure(0, "network"), "remove-member").message).toMatch(
      /could not be reached/,
    );
    expect(describeActionFailure(new Error(SERVER_TEXT), "change-role").message).not.toContain(
      SERVER_TEXT,
    );
  });
});
