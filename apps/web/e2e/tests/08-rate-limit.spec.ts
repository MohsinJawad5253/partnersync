// The per-visitor sign-in limit through the real proxy, in the web server that takes the visitor's address from the TCP
// socket (the setting a self-hosted deployment uses). Wrong-password attempts from the browser end in 429 with a wait
// shown to the person; headers a visitor can forge (X-Forwarded-For and the proxy's own) change nothing; and the limit
// is per VISITOR, not per web server, so another visitor of the same API is not locked out.
//
// Isolated on purpose: it uses a made-up email that belongs to nobody, runs once (desktop project: the limiter is in the
// API process and the socket address is shared by the whole run), and the address it exhausts is used by no other test
// (every other test comes in through the header-mode server with its own made-up address).
import { request as playwrightRequest } from "@playwright/test";
import { newEmail, newPassword, ProxyClient, VISITOR_HEADER } from "../support/api-client";
import { expect, test } from "../support/fixtures";
import { heading, main } from "../support/ui";

test("wrong passwords from the browser end in 429 with a wait; forged forwarding headers do not reset or bypass it; another visitor is not affected", async ({
  openVisitor,
  state,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "once per run: the limiter is per API process");

  const nobody = newEmail("nobody");
  const visitor = await openVisitor({ label: "guesser", server: "socket" });
  const { page } = visitor;
  await page.goto("/sign-in");
  await expect(heading(page, "Sign in")).toBeVisible();

  let attemptsBeforeLimit = 0;
  let limitMessage = "";
  for (let attempt = 1; attempt <= 14; attempt += 1) {
    await page.getByLabel("Email").fill(nobody);
    await page.getByLabel("Password").fill(newPassword());
    const [answer] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/auth/sign-in/email"),
      page.getByRole("button", { name: "Sign in" }).click(),
    ]);
    const alert = main(page).getByRole("alert").filter({ hasText: /\S/ });
    if (answer.status() === 429) {
      await expect(alert).toContainText("Too many attempts");
      limitMessage = (await alert.textContent()) ?? "";
      break;
    }
    expect(answer.status(), `attempt ${attempt}`).toBe(401);
    await expect(alert).toHaveText("The email or password is not right.");
    attemptsBeforeLimit = attempt;
    // The form is ready for the next attempt when the button no longer says it is busy.
    await expect(page.getByRole("button", { name: "Sign in" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  }
  // The API allows 10 sign-in attempts per visitor per 10 minutes (apps/api/README.md).
  expect(attemptsBeforeLimit).toBe(10);
  expect(limitMessage).toMatch(/Try again in \d+ (seconds|minutes)\./);

  // Forged headers sent straight to the web port: the answer is still 429, because the visitor is still the same socket.
  const direct = await playwrightRequest.newContext({ baseURL: state.socketWeb });
  try {
    const forged: Record<string, string>[] = [
      { "x-forwarded-for": "203.0.113.50" },
      { "x-real-ip": "203.0.113.51" },
      { forwarded: "for=203.0.113.53" },
      { "x-ps-client-ip": "203.0.113.52" },
      { "x-ps-proxy-secret": "a-wrong-secret-of-some-length", "x-ps-client-ip": "203.0.113.55" },
      { "x-ps-socket-ip": "203.0.113.56" },
      { [VISITOR_HEADER]: "203.0.113.57" },
    ];
    for (const extra of forged) {
      const reply = await direct.post("/api/v1/auth/sign-in/email", {
        headers: { origin: state.socketWeb, ...extra },
        data: { email: nobody, password: newPassword() },
      });
      expect(reply.status(), `forged ${Object.keys(extra).join(" + ")}`).toBe(429);
      expect(reply.headers()["retry-after"]).toMatch(/^\d+$/);
    }
  } finally {
    await direct.dispose();
  }

  // Another visitor of the same API (the header-mode web server, a different made-up address) is not limited.
  const other = new ProxyClient(state.web);
  expect(
    (await other.signIn(nobody, newPassword())).status,
    "another visitor gets the normal answer",
  ).toBe(401);
});
