import { describe, expect, it } from "vitest";
import { captureResetToken, requestResetToken, type ResetRequester } from "./reset-token.js";

/** A stand-in for Better Auth: calls the callback the way requestPasswordReset does (awaited), after a delay. */
function fakeAuth(tokenFor: (email: string) => string | null, delayMs = 5): ResetRequester {
  return {
    api: {
      requestPasswordReset: async ({ body }) => {
        const token = tokenFor(body.email);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (token !== null) await captureResetToken({ token });
        return { status: true };
      },
    },
  };
}

describe("requestResetToken", () => {
  it("returns the token the callback received during this call", async () => {
    expect(
      await requestResetToken(
        fakeAuth(() => "tok-1"),
        "a@example.test",
      ),
    ).toBe("tok-1");
  });

  it("returns null when no user has the email (the callback is never called)", async () => {
    expect(
      await requestResetToken(
        fakeAuth(() => null),
        "none@example.test",
      ),
    ).toBeNull();
  });

  it("keeps simultaneous requests apart", async () => {
    const auth = fakeAuth((email) => `token-for-${email}`, 10);
    const emails = Array.from({ length: 8 }, (_, i) => `u${i}@example.test`);
    const tokens = await Promise.all(emails.map((email) => requestResetToken(auth, email)));
    expect(tokens).toEqual(emails.map((email) => `token-for-${email}`));
  });

  it("a callback outside any request keeps nothing: the token is dropped", async () => {
    await captureResetToken({ token: "stray" });
    expect(
      await requestResetToken(
        fakeAuth(() => null),
        "x@example.test",
      ),
    ).toBeNull();
  });
});
