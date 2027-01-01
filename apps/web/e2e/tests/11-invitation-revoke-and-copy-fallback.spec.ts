// Two more things an Admin does with an invitation: copy its link when the browser refuses the clipboard (the page
// selects the text instead and says how to copy it), and revoke it (the link stops working, the audit log says so).
import { newEmail } from "../support/api-client";
import { expect, test } from "../support/fixtures";
import { enterOrg, goToPage, main, shownLink } from "../support/ui";

test("copy fallback: when the browser refuses the clipboard, the link is selected and the page says how to copy it", async ({
  openVisitor,
  state,
}) => {
  const admin = await openVisitor({ label: "Alpha Admin" });
  await admin.loginAs(state.people.alphaAdmin);
  // A browser (or a policy) that refuses clipboard writes, as the Clipboard API allows it to.
  await admin.page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: () => Promise.reject(new DOMException("refused", "NotAllowedError")),
    });
  });
  await enterOrg(admin.page, "Org Alpha");
  await goToPage(admin.page, "Invitations", "Invitations");
  await admin.page.getByLabel("Email address").fill(newEmail("fallback.guest"));
  await admin.page.getByRole("button", { name: "Create invitation" }).click();
  const link = await shownLink(admin.page);

  await admin.page.getByRole("button", { name: "Copy link" }).click();
  await expect(
    admin.page.getByText(
      "The link is selected. Press Control and C, or Command and C, to copy it.",
    ),
  ).toBeVisible();
  const selected = await admin.page.evaluate(() => {
    const field = document.activeElement as HTMLTextAreaElement;
    return field.value.slice(field.selectionStart, field.selectionEnd);
  });
  expect(selected, "the whole link is selected in the field that has the focus").toBe(link);
});

test("revoke: the Admin revokes a pending invitation after a confirmation; its link stops working; the audit log records it", async ({
  openVisitor,
  state,
}) => {
  const email = newEmail("revoked.guest");
  const admin = await openVisitor({ label: "Alpha Admin" });
  await admin.loginAs(state.people.alphaAdmin);
  await enterOrg(admin.page, "Org Alpha");
  await goToPage(admin.page, "Invitations", "Invitations");
  await admin.page.getByLabel("Email address").fill(email);
  await admin.page.getByRole("button", { name: "Create invitation" }).click();
  const link = await shownLink(admin.page);

  await admin.page.getByRole("button", { name: `Revoke invitation for ${email}` }).click();
  const dialog = admin.page.getByRole("dialog", { name: "Revoke this invitation?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Revoke invitation" }).click();
  await expect(
    main(admin.page).getByText("The invitation was revoked. Its link no longer works."),
  ).toBeVisible();
  const row = admin.page
    .getByRole("list", { name: "Invitations" })
    .getByRole("listitem")
    .filter({ hasText: email });
  await expect(row.locator(".badge.status-revoked")).toHaveText("Revoked");
  await expect(row.getByRole("button", { name: /Revoke invitation for/ })).toHaveCount(0);

  const guest = await openVisitor({ label: "Guest" });
  await guest.page.goto(link);
  await expect(
    guest.page.getByText("This invitation is not valid.", { exact: false }),
  ).toBeVisible();

  await goToPage(admin.page, "Audit log", "Audit log");
  await expect(
    admin.page.getByRole("heading", { level: 2, name: "Invitation revoked" }).first(),
  ).toBeVisible();
  await expect(
    admin.page.getByRole("heading", { level: 2, name: "Invitation created" }).first(),
  ).toBeVisible();
});
