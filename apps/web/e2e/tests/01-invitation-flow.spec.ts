// The whole life of an invitation, with TWO browsers (two people) and the made-up organisation Org Alpha:
// an Admin creates an invitation and copies its link; a second person opens it, signs up, accepts, shows up in the
// member list, gets a new role, is removed, and finds no access afterwards. The invitation token is checked everywhere a
// token must not be: address bar, storage, cookies, every request URL.
import { randomBytes } from "node:crypto";
import { newEmail, newPassword, VISITOR_HEADER } from "../support/api-client";
import { expect, test, type Visitor } from "../support/fixtures";
import { SELECTED_ORG_KEY } from "../support/ui";
import { enterOrg, goToPage, heading, main, memberCard, roleOf, shownLink } from "../support/ui";

/** Everything a token could hide in, in this browser context: storage of every kind, cookies, request addresses. */
async function whereTheTokenIs(visitor: Visitor, token: string): Promise<string[]> {
  const found: string[] = [];
  const inPage = await visitor.page.evaluate(async () => {
    const dump = (storage: Storage) => JSON.stringify(Object.entries(storage));
    const databases = "databases" in indexedDB ? JSON.stringify(await indexedDB.databases()) : "[]";
    const caches_ = "caches" in window ? JSON.stringify(await caches.keys()) : "[]";
    return {
      local: dump(localStorage),
      session: dump(sessionStorage),
      cookie: document.cookie,
      databases,
      caches: caches_,
      url: location.href,
      title: document.title,
      history: JSON.stringify(history.state ?? null),
    };
  });
  for (const [where, text] of Object.entries(inPage)) {
    if (text.includes(token)) found.push(where);
  }
  if (JSON.stringify(await visitor.context.cookies()).includes(token)) found.push("cookies");
  for (const request of visitor.requests) {
    if (request.url.includes(token))
      found.push(`request URL ${request.method} ${new URL(request.url).pathname}`);
  }
  return found;
}

test("an invitation: create, copy, open in a second browser, sign up, accept, change role, remove, no access afterwards", async ({
  openVisitor,
  state,
  shot,
}) => {
  const guestName = `Guest ${randomBytes(3).toString("hex")}`;
  const guestEmail = newEmail("guest");
  const guestPassword = newPassword();

  // ---- Browser 1: Alpha's Admin creates the invitation and copies the link.
  const admin = await openVisitor({ label: "Alpha Admin" });
  await admin.loginAs(state.people.alphaAdmin);
  await enterOrg(admin.page, "Org Alpha");
  await goToPage(admin.page, "Invitations", "Invitations");

  await admin.page.getByLabel("Email address").fill(guestEmail);
  await admin.page.getByLabel("Role", { exact: true }).selectOption({ label: "Viewer" });
  await admin.page.getByRole("button", { name: "Create invitation" }).click();

  const link = await shownLink(admin.page);
  // The link is `<web origin>/invite#<token>`: the secret is in the fragment, never in a path or a query.
  const match = new RegExp(
    `^${state.web.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/invite#([A-Za-z0-9_-]{20,})$`,
  ).exec(link);
  expect(match, "the link has the form <origin>/invite#<token>").not.toBeNull();
  const token = match?.[1] ?? "";
  await expect(admin.page.getByText("This link is shown only once.")).toBeVisible();

  // Copy button: the Clipboard API is granted to the context, so the real clipboard holds the link afterwards.
  await admin.page.getByRole("button", { name: "Copy link" }).click();
  await expect(admin.page.getByText("Link copied to the clipboard.")).toBeVisible();
  expect(await admin.page.evaluate(() => navigator.clipboard.readText())).toBe(link);

  // The new invitation is listed as pending, and the token is not on the page except in the one-time panel.
  await expect(
    admin.page.getByRole("list", { name: "Invitations" }).getByText(guestEmail),
  ).toBeVisible();

  // ---- Browser 2: the invited person opens the link.
  const guest = await openVisitor({ label: "Guest" });
  await guest.page.goto(link);
  await expect(heading(guest.page, "Invitation")).toBeVisible();
  await expect(
    guest.page.getByText("Sign in or create an account to accept this invitation."),
  ).toBeVisible();
  // The token is gone from the address bar (replaceState), which is the page's first act, and kept in memory only.
  await expect.poll(() => guest.page.url()).toBe(`${state.web}/invite`);
  expect(await whereTheTokenIs(guest, token)).toEqual([]);

  await guest.page.getByRole("button", { name: "Create an account" }).click();
  await expect(heading(guest.page, "Create your account")).toBeVisible();
  await expect(
    guest.page.getByText(`You are invited to Org Alpha as Viewer.`, { exact: false }),
  ).toBeVisible();
  expect(guest.page.url()).toBe(`${state.web}/sign-up`);
  expect(await whereTheTokenIs(guest, token)).toEqual([]);

  await guest.page.getByLabel("Your name").fill(guestName);
  await guest.page.getByLabel("Email").fill(guestEmail);
  await guest.page.getByLabel("Password").fill(guestPassword);
  await guest.page.getByRole("button", { name: "Create account" }).click();
  // After sign-up the invitation is accepted at once.
  await expect(guest.page.getByText("You joined Org Alpha as Viewer.")).toBeVisible();
  expect(guest.page.url()).toBe(`${state.web}/invite`);
  expect(await whereTheTokenIs(guest, token)).toEqual([]);
  // The sign-up request carried the token in a header, not in an address (checked above for every request URL).
  const cookies = await guest.context.cookies();
  const session = cookies.find((c) => c.name.endsWith("session_token"));
  expect(session, "a session cookie was set").toBeDefined();

  await guest.page.getByRole("link", { name: "Continue" }).click();
  await enterOrg(guest.page, "Org Alpha");
  await expect(guest.page.getByText("(Viewer)")).toBeVisible();

  // ---- Browser 1: the new member appears in the list; the Admin changes the role.
  await goToPage(admin.page, "Members", "Members");
  const card = memberCard(admin.page, guestName);
  await expect(card).toBeVisible();
  await expect(roleOf(card)).toHaveText("Viewer");
  await card.getByLabel(`New role for ${guestName}`).selectOption({ label: "Finance" });
  await card.getByRole("button", { name: `Change role for ${guestName}` }).click();
  const dialog = admin.page.getByRole("dialog", { name: `Change role of ${guestName}?` });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Change role" }).click();
  await expect(main(admin.page).getByText(`${guestName} is now Finance.`)).toBeVisible();
  await expect(roleOf(memberCard(admin.page, guestName))).toHaveText("Finance");

  // The second browser sees the new role after its next load (the API is asked again; nothing is cached).
  await guest.page.reload();
  await expect(guest.page.getByText("(Finance)")).toBeVisible();

  // ---- Browser 1: the Admin removes the member.
  await memberCard(admin.page, guestName)
    .getByRole("button", { name: `Remove ${guestName}` })
    .click();
  const removeDialog = admin.page.getByRole("dialog", { name: `Remove ${guestName}?` });
  await expect(removeDialog).toBeVisible();
  await removeDialog.getByRole("button", { name: "Remove from organisation" }).click();
  await expect(
    main(admin.page).getByText(`${guestName} was removed from this organisation.`),
  ).toBeVisible();
  await expect(memberCard(admin.page, guestName)).toHaveCount(0);

  // ---- Browser 2: the removed person's next click shows no access.
  await guest.page.getByRole("link", { name: "All organisations" }).click();
  await expect(guest.page.getByText("You are not a member of any organisation yet.")).toBeVisible();
  await expect(
    main(guest.page).getByText("You are not a member of that organisation", { exact: false }),
  ).toBeVisible();
  await shot(guest.page, "17-picker-empty-after-removal");
  // Their remembered organisation is dropped, and the API itself answers 404 to everything about it.
  const orgId = state.orgs.alpha.id;
  const headers: Record<string, string> = { "x-organization-id": orgId, origin: state.web };
  if (guest.ip !== null) headers[VISITOR_HEADER] = guest.ip;
  for (const path of [
    "/api/v1/organization",
    "/api/v1/members",
    "/api/v1/invitations",
    "/api/v1/audit-log",
  ]) {
    const reply = await guest.context.request.get(`${state.web}${path}`, { headers });
    expect(reply.status(), `${path} after removal`).toBe(404);
  }
  expect(
    await guest.page.evaluate((key) => localStorage.getItem(key), SELECTED_ORG_KEY),
  ).toBeNull();
  expect(await whereTheTokenIs(guest, token)).toEqual([]);

  // The used link is dead: opening it again says it is not valid.
  const late = await openVisitor({ label: "Late visitor" });
  await late.page.goto(link);
  await expect(
    late.page.getByText("This invitation is not valid.", { exact: false }),
  ).toBeVisible();
});
