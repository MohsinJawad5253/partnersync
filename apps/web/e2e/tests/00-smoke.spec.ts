import { expect, test } from "../support/fixtures";
import { enterOrg, heading, signInWithForm } from "../support/ui";

test("an Admin signs in on the sign-in page and reaches the overview of the organisation", async ({
  openVisitor,
  state,
}) => {
  const alice = await openVisitor({ label: "Alpha Admin" });
  const { page } = alice;
  await signInWithForm(page, state.people.alphaAdmin.email, state.people.alphaAdmin.password);
  await expect(heading(page, "Your organisations")).toBeVisible();
  await enterOrg(page, "Org Alpha");
  await expect(page.getByText("Your role")).toBeVisible();
});
