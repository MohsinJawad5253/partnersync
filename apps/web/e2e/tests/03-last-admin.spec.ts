// The only Admin of Org Alpha tries to remove herself and to demote herself. The API refuses (409 last_admin) and the page
// says so in a specific sentence, inside the dialog, and nothing changes.
import { expect, test } from "../support/fixtures";
import { enterOrg, goToPage, main, memberCard, roleOf } from "../support/ui";

const MESSAGE =
  "This would leave the organisation without an Admin. Make another person an Admin first, then try again.";

test("the only Admin cannot remove or demote herself, and sees why", async ({
  openVisitor,
  state,
  shot,
}) => {
  const admin = await openVisitor({ label: "Alpha Admin" });
  await admin.loginAs(state.people.alphaAdmin);
  await enterOrg(admin.page, "Org Alpha");
  await goToPage(admin.page, "Members", "Members");
  const me = () => memberCard(admin.page, "Alpha Admin");
  await expect(me()).toBeVisible();
  await expect(roleOf(me())).toHaveText("Admin");

  // Remove herself.
  await me().getByRole("button", { name: "Remove Alpha Admin" }).click();
  const removeDialog = admin.page.getByRole("dialog", { name: "Remove Alpha Admin?" });
  await expect(removeDialog.getByText("This is your own account.")).toBeVisible();
  await removeDialog.getByRole("button", { name: "Remove from organisation" }).click();
  await expect(removeDialog.getByRole("alert")).toHaveText(MESSAGE);
  await shot(admin.page, "16-last-admin-error", { fullPage: false });
  await removeDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(removeDialog).toHaveCount(0);
  await expect(me()).toBeVisible();

  // Demote herself.
  await me().getByLabel("New role for Alpha Admin").selectOption({ label: "Viewer" });
  await me().getByRole("button", { name: "Change role for Alpha Admin" }).click();
  const roleDialog = admin.page.getByRole("dialog", { name: "Change role of Alpha Admin?" });
  await expect(roleDialog.getByText("This is your own account.")).toBeVisible();
  await roleDialog.getByRole("button", { name: "Change role" }).click();
  await expect(roleDialog.getByRole("alert")).toHaveText(MESSAGE);
  await roleDialog.getByRole("button", { name: "Cancel" }).click();

  // Nothing changed: she is still the Admin, after a reload too.
  await admin.page.reload();
  await expect(roleOf(me())).toHaveText("Admin");
  await expect(main(admin.page).getByText("Organisation: Org Alpha")).toBeVisible();
});
