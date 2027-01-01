// An Admin creates a password reset link for another member; the member uses it in a second browser. The link is shown
// once, travels in the fragment, is removed from the address bar, works once, and changes which password signs in.
import { randomBytes } from "node:crypto";
import { inviteNewPerson, newPassword, ProxyClient } from "../support/api-client";
import { expect, test, type Visitor } from "../support/fixtures";
import {
  enterOrg,
  goToPage,
  heading,
  main,
  memberCard,
  shownLink,
  signInWithForm,
} from "../support/ui";

async function tokenIsNowhere(visitor: Visitor, token: string): Promise<void> {
  const inPage = await visitor.page.evaluate(() =>
    JSON.stringify([
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      document.cookie,
      location.href,
      document.title,
    ]),
  );
  expect(inPage.includes(token), "token in the address bar or in storage").toBe(false);
  expect(JSON.stringify(await visitor.context.cookies()).includes(token), "token in a cookie").toBe(
    false,
  );
  for (const request of visitor.requests) {
    expect(
      request.url.includes(token),
      `token in the address of a request (${request.method})`,
    ).toBe(false);
  }
}

test("a reset link: shown once, used in a second browser, old password stops working, link works only once", async ({
  openVisitor,
  state,
}) => {
  // A member who can still sign in with the old password, with a session open in a third browser.
  const adminApi = new ProxyClient(state.web);
  ProxyClient.expect(
    await adminApi.signIn(state.people.alphaAdmin.email, state.people.alphaAdmin.password),
    200,
    "sign in",
  );
  const member = await inviteNewPerson(adminApi, state.orgs.alpha.id, {
    // A name no other run of this API (the other project of the suite) used, so the card is found by name.
    name: `Reset Rita ${randomBytes(3).toString("hex")}`,
    emailLabel: "reset.rita",
    role: "viewer",
  });
  const oldSession = await openVisitor({ label: "Rita's old session" });
  await oldSession.loginAs(member);
  await oldSession.page.goto("/orgs");
  await expect(heading(oldSession.page, "Your organisations")).toBeVisible();

  // ---- Browser 1: the Admin creates the link.
  const admin = await openVisitor({ label: "Alpha Admin" });
  await admin.loginAs(state.people.alphaAdmin);
  await enterOrg(admin.page, "Org Alpha");
  await goToPage(admin.page, "Members", "Members");
  await memberCard(admin.page, member.name)
    .getByRole("button", { name: `Create reset link for ${member.name}` })
    .click();
  const dialog = admin.page.getByRole("dialog", {
    name: `Create a reset link for ${member.name}?`,
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Create link" }).click();

  const link = await shownLink(admin.page);
  const parts = new RegExp(
    `^${state.web.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/reset#([A-Za-z0-9_.-]{20,})$`,
  ).exec(link);
  expect(parts, "the link has the form <origin>/reset#<token>").not.toBeNull();
  const token = parts?.[1] ?? "";
  await expect(admin.page.getByText("This link is shown only once.")).toBeVisible();
  await admin.page.getByRole("button", { name: "Copy link" }).click();
  await expect(admin.page.getByText("Link copied to the clipboard.")).toBeVisible();
  expect(await admin.page.evaluate(() => navigator.clipboard.readText())).toBe(link);
  // Closing the panel hides the link for good.
  await admin.page.getByRole("button", { name: "Close and hide the link" }).click();
  await expect(admin.page.getByText(link)).toHaveCount(0);
  await expect(admin.page.getByRole("textbox", { name: /password reset link/ })).toHaveCount(0);

  // ---- Browser 2: the member opens the link and sets a new password.
  const newPass = newPassword();
  const member2 = await openVisitor({ label: "Rita" });
  await member2.page.goto(link);
  await expect(heading(member2.page, "Reset your password")).toBeVisible();
  await expect.poll(() => member2.page.url()).toBe(`${state.web}/reset`);
  await tokenIsNowhere(member2, token);

  await member2.page.getByLabel("New password", { exact: true }).fill(newPass);
  await member2.page.getByLabel("Repeat the new password").fill(newPass);
  await member2.page.getByRole("button", { name: "Change password" }).click();
  await expect(
    main(member2.page).getByText("Your password was changed.", { exact: false }),
  ).toBeVisible();
  await tokenIsNowhere(member2, token);

  // Every session of the member ended with the reset: the old browser is signed out.
  const stale = await oldSession.context.request.get(`${state.web}/api/v1/me`, {
    headers: oldSession.ip === null ? {} : { "x-e2e-visitor": oldSession.ip },
  });
  expect(stale.status()).toBe(401);

  // ---- Browser 4: the old password fails, the new one works.
  const fresh = await openVisitor({ label: "Rita signing in" });
  await signInWithForm(fresh.page, member.email, member.password);
  await expect(main(fresh.page).getByText("The email or password is not right.")).toBeVisible();
  await fresh.page.getByLabel("Password").fill(newPass);
  await fresh.page.getByRole("button", { name: "Sign in" }).click();
  await expect(heading(fresh.page, "Your organisations")).toBeVisible();

  // ---- The link cannot be used twice.
  const again = await openVisitor({ label: "Second try" });
  await again.page.goto(link);
  await expect(again.page.getByLabel("New password", { exact: true })).toBeVisible();
  const second = newPassword();
  await again.page.getByLabel("New password", { exact: true }).fill(second);
  await again.page.getByLabel("Repeat the new password").fill(second);
  await again.page.getByRole("button", { name: "Change password" }).click();
  await expect(
    main(again.page).getByText("This reset link is not valid.", { exact: false }),
  ).toBeVisible();
  // And the password the second try wanted did not become the password.
  const check = new ProxyClient(state.web);
  expect((await check.signIn(member.email, second)).status).toBe(401);
  expect((await check.signIn(member.email, newPass)).status).toBe(200);
});
