// One person is an Admin of both made-up organisations. Switching must leave NOTHING of Org Alpha on screen once Org Beta
// is chosen: not even from a request that was still on its way, and a second tab of the same browser follows the switch.
import { expect, test, type Visitor } from "../support/fixtures";
import { enterOrg, goToPage, heading, main, SELECTED_ORG_KEY } from "../support/ui";

const ALPHA_ONLY = ["Alpha Viewer", "Alpha Finance"];

async function nothingOfAlpha(
  visitor: Visitor,
  page = visitor.page,
  alphaEmails: string[] = [],
): Promise<void> {
  const text = await page.evaluate(() => document.body.innerText);
  for (const needle of [...ALPHA_ONLY, ...alphaEmails]) {
    expect(text.includes(needle), `"${needle}" of Org Alpha is still on the page`).toBe(false);
  }
}

test("switching organisation while the members of the first are still loading: nothing of Org Alpha is shown under Org Beta", async ({
  openVisitor,
  state,
}) => {
  const alice = await openVisitor({ label: "Alpha Admin (both organisations)" });
  await alice.loginAs(state.people.alphaAdmin);
  await enterOrg(alice.page, "Org Alpha");
  await goToPage(alice.page, "Members", "Members");
  await expect(alice.page.getByRole("heading", { level: 2, name: "Alpha Viewer" })).toBeVisible();

  // Hold ONLY the members request of Org Alpha: the real answer is fetched, then kept until the test lets it go.
  let holding = false;
  let held: () => void = () => undefined;
  const heldSeen = new Promise<void>((resolve) => (held = resolve));
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let lateAnswer: "delivered" | "refused" | "not reached" = "not reached";
  await alice.page.route("**/api/v1/members", async (route) => {
    if (!holding || route.request().headers()["x-organization-id"] !== state.orgs.alpha.id) {
      await route.continue();
      return;
    }
    const answer = await route.fetch();
    held();
    await gate;
    try {
      await route.fulfill({ response: answer });
      lateAnswer = "delivered";
    } catch {
      lateAnswer = "refused"; // the page had already given up on the request
    }
  });

  holding = true;
  const aborted = alice.page.waitForEvent("requestfailed", {
    predicate: (request) =>
      new URL(request.url()).pathname === "/api/v1/members" &&
      /ABORTED/i.test(request.failure()?.errorText ?? ""),
    timeout: 15_000,
  });
  await alice.page.reload();
  await heldSeen;
  await expect(alice.page.getByText("Loading members…")).toBeVisible();

  // Switch to Org Beta while Alpha's answer is still held.
  await alice.page.getByLabel("Switch to").selectOption({ label: "Org Beta (Admin)" });
  await alice.page.getByRole("button", { name: "Switch organisation" }).click();
  await expect(alice.page.getByText("Organisation: Org Beta")).toBeVisible();
  await expect(alice.page.getByRole("heading", { level: 2, name: "Beta Viewer" })).toBeVisible();
  await nothingOfAlpha(alice);

  // The page gave up on Alpha's request (the browser reports it as aborted), then the held answer is let go.
  await aborted;
  release();
  await expect.poll(() => lateAnswer).not.toBe("not reached");
  await alice.page.waitForTimeout(500);
  await nothingOfAlpha(alice);
  await expect(alice.page.getByText("Organisation: Org Beta")).toBeVisible();
  await expect(alice.page.getByRole("heading", { level: 2, name: "Beta Admin" })).toBeVisible();
  expect(await alice.page.evaluate((key) => localStorage.getItem(key), SELECTED_ORG_KEY)).toBe(
    state.orgs.beta.id,
  );
  // Whether the held answer could still be handed to the browser (`lateAnswer`) does not matter: the page had aborted
  // that request, and the checks above show nothing of it was drawn. (A late answer that the page does NOT abort is the
  // job of the unit tests of the store, with a fetch that ignores the abort signal.)
});

test("a second tab of the same browser follows the switch and clears Org Alpha", async ({
  openVisitor,
  state,
}) => {
  const alice = await openVisitor({ label: "Alpha Admin (both organisations)" });
  await alice.loginAs(state.people.alphaAdmin);
  const tab1 = alice.page;
  await enterOrg(tab1, "Org Alpha");
  await goToPage(tab1, "Members", "Members");
  const tab2 = await alice.newPage();
  await tab2.goto("/members");
  await expect(heading(tab2, "Members")).toBeVisible();
  await expect(tab2.getByRole("heading", { level: 2, name: "Alpha Viewer" })).toBeVisible();

  await tab1.getByLabel("Switch to").selectOption({ label: "Org Beta (Admin)" });
  await tab1.getByRole("button", { name: "Switch organisation" }).click();
  await expect(tab1.getByText("Organisation: Org Beta")).toBeVisible();

  // The other tab learns about it through the broadcast channel: it clears Alpha's data and says so.
  await expect(tab2.getByText("Organisation: Org Beta")).toBeVisible();
  await expect(
    main(tab2).getByText("The organisation was changed in another tab.", { exact: false }),
  ).toBeVisible();
  await expect(tab2.getByRole("heading", { level: 2, name: "Beta Viewer" })).toBeVisible();
  await nothingOfAlpha(alice, tab2);
  await nothingOfAlpha(alice, tab1);
});

test("signing out in one tab signs the other tab out", async ({ openVisitor, state }) => {
  const alice = await openVisitor({ label: "Alpha Admin" });
  await alice.loginAs(state.people.alphaAdmin);
  const tab1 = alice.page;
  await enterOrg(tab1, "Org Alpha");
  await goToPage(tab1, "Members", "Members");
  const tab2 = await alice.newPage();
  await tab2.goto("/members");
  await expect(tab2.getByRole("heading", { level: 2, name: "Alpha Viewer" })).toBeVisible();

  await tab1.getByRole("button", { name: "Sign out" }).click();
  await expect(heading(tab1, "Sign in")).toBeVisible();
  await expect(heading(tab2, "Sign in")).toBeVisible();
  await expect(tab2.getByText("Alpha Viewer")).toHaveCount(0);
  const reply = await alice.context.request.get(`${state.web}/api/v1/me`, {
    headers: alice.ip === null ? {} : { "x-e2e-visitor": alice.ip },
  });
  expect(reply.status()).toBe(401);
});
