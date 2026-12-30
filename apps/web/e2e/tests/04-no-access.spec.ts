// People who may not see a page, and people who are not members of the organisation they ask for. The API decides each
// of these; the page must show its answer in plain words. A hidden button is a courtesy, so the tests open the addresses
// directly (what a person who types the address, or follows an old bookmark, does).
import { expect, test } from "../support/fixtures";
import { enterOrg, heading, main, SELECTED_ORG_KEY } from "../support/ui";

const PAGES = [
  { path: "/members", title: "Members" },
  { path: "/invitations", title: "Invitations" },
  { path: "/audit-log", title: "Audit log" },
];

for (const who of ["alphaViewer", "alphaFinance"] as const) {
  test(`${who}: the pages for Admins say "no permission", and the API says 403`, async ({
    openVisitor,
    state,
  }) => {
    const person = state.people[who];
    const visitor = await openVisitor({ label: person.name });
    await visitor.loginAs(person);
    await enterOrg(visitor.page, "Org Alpha");

    // The navigation shows only what the role may open (a courtesy).
    const nav = visitor.page.getByRole("navigation", { name: "Pages of this organisation" });
    await expect(nav.getByRole("link", { name: "Overview" })).toBeVisible();
    for (const { title } of PAGES)
      await expect(nav.getByRole("link", { name: title })).toHaveCount(0);

    for (const { path, title } of PAGES) {
      const responses: number[] = [];
      visitor.page.on("response", (response) => {
        if (new URL(response.url()).pathname === `/api/v1${path}`)
          responses.push(response.status());
      });
      await visitor.page.goto(path);
      await expect(heading(visitor.page, title)).toBeVisible();
      await expect(
        main(visitor.page).getByText("You do not have permission to see this page."),
      ).toBeVisible();
      // No retry button: asking again cannot help.
      await expect(visitor.page.getByRole("button", { name: "Try again" })).toHaveCount(0);
      expect(responses, `the API's answer for ${path}`).toContain(403);
    }
  });
}

test("an organisation the person is not a member of: the API says 404 and the page shows the picker with a notice", async ({
  openVisitor,
  state,
}) => {
  const visitor = await openVisitor({ label: "Alpha Viewer" });
  await visitor.loginAs(state.people.alphaViewer);
  await visitor.page.goto("/sign-in");
  // Org Beta exists, but this person is not in it (the remembered organisation of a browser is not proof of anything).
  await visitor.page.evaluate(
    ([key, id]) => localStorage.setItem(key as string, id as string),
    [SELECTED_ORG_KEY, state.orgs.beta.id],
  );
  const statuses: number[] = [];
  visitor.page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/v1/organization")
      statuses.push(response.status());
  });
  await visitor.page.goto("/overview");
  await expect(heading(visitor.page, "Your organisations")).toBeVisible();
  await expect(
    main(visitor.page).getByText(
      "You are not a member of that organisation, or it no longer exists.",
      {
        exact: false,
      },
    ),
  ).toBeVisible();
  expect(statuses).toContain(404);
  // The picker lists only the organisation the person is in, and nothing of Org Beta.
  await expect(visitor.page.getByRole("button", { name: "Open Org Alpha" })).toBeVisible();
  await expect(visitor.page.getByText("Org Beta")).toHaveCount(0);
  expect(
    await visitor.page.evaluate((key) => localStorage.getItem(key), SELECTED_ORG_KEY),
  ).toBeNull();

  // Another made-up organisation id behaves the same.
  await visitor.page.evaluate(
    ([key, id]) => localStorage.setItem(key as string, id as string),
    [SELECTED_ORG_KEY, "00000000-0000-4000-8000-000000000000"],
  );
  await visitor.page.goto("/members");
  await expect(heading(visitor.page, "Your organisations")).toBeVisible();
});
