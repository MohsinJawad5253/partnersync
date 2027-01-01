// Keyboard only, no mouse: the skip link, the tab order, Enter and Space, the sign-in form with its errors, the members
// page, the dialogs (focus stays inside, Escape closes, focus returns to the button that opened it) and the switcher.
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { enterOrg, goToPage, heading, main } from "../support/ui";

/** A short description of the element that has the focus: its accessible name, or its tag. */
async function focusedName(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (el === null || el === document.body) return "(page)";
    const labelled = el.getAttribute("aria-label");
    if (labelled !== null) return labelled;
    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement
    ) {
      return el.labels?.[0]?.textContent?.trim() ?? el.name;
    }
    return (el.textContent ?? el.tagName).trim().replace(/\s+/g, " ").slice(0, 60);
  });
}

test("sign-in by keyboard: skip link, tab order, errors that take focus, Enter submits", async ({
  openVisitor,
  state,
}) => {
  const visitor = await openVisitor({ label: "keyboard" });
  const { page } = visitor;
  await page.goto("/sign-in");
  await expect(heading(page, "Sign in")).toBeFocused(); // the page heading takes focus when the page appears

  // Backwards from the heading: the skip link, which is visible while it has focus, and which moves focus to the content.
  await page.keyboard.press("Shift+Tab");
  const skip = page.getByRole("link", { name: "Skip to main content" });
  await expect(skip).toBeFocused();
  const box = await skip.boundingBox();
  expect(box, "the skip link is on screen while focused").not.toBeNull();
  expect(box?.y ?? -1).toBeGreaterThanOrEqual(0);
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-content")).toBeFocused();

  // Forward: Email, Password, Sign in, and nothing else in the form.
  const order: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press("Tab");
    order.push(await focusedName(page));
  }
  expect(order).toEqual(["Email", "Password", "Sign in"]);

  // Space on the button submits the empty form: the first error takes focus, tied to its field.
  await page.keyboard.press("Space");
  const email = page.getByLabel("Email");
  await expect(email).toBeFocused();
  await expect(email).toHaveAttribute("aria-invalid", "true");
  const describedBy = (await email.getAttribute("aria-describedby")) ?? "";
  expect(describedBy).not.toBe("");
  await expect(page.locator(`[id="${describedBy.split(" ")[0] ?? ""}"]`)).toHaveText(
    "This field is required.",
  );

  // A wrong password by keyboard: Enter in the password field submits, the alert says so.
  await page.keyboard.type(state.people.betaViewer.email);
  await page.keyboard.press("Tab");
  await page.keyboard.type("a-wrong-password-of-some-length");
  await page.keyboard.press("Enter");
  await expect(main(page).getByRole("alert").filter({ hasText: /\S/ })).toHaveText(
    "The email or password is not right.",
  );

  // And the right one.
  await page.getByLabel("Password").fill(state.people.betaViewer.password);
  await page.getByLabel("Password").press("Enter");
  await expect(heading(page, "Your organisations")).toBeVisible();
  await expect(heading(page, "Your organisations")).toBeFocused();
});

test("members page by keyboard: tab order, dialog with focus trap, Escape returns focus, switcher by keyboard", async ({
  openVisitor,
  state,
}) => {
  const visitor = await openVisitor({ label: "keyboard Admin" });
  await visitor.loginAs(state.people.alphaAdmin);
  const { page } = visitor;
  await enterOrg(page, "Org Alpha");
  await goToPage(page, "Members", "Members");
  await expect(page.getByRole("heading", { level: 2, name: "Alpha Viewer" })).toBeVisible();
  await expect(heading(page, "Members")).toBeFocused();

  // The tab order from the top of the page: switcher, navigation, sign-out, then the content in reading order.
  // (Backwards from the heading the first stops are the switcher, the navigation and sign-out; start at the skip link.)
  await page.getByRole("link", { name: "Skip to main content" }).focus();
  const stops: string[] = [];
  for (let i = 0; i < 9; i += 1) {
    await page.keyboard.press("Tab");
    stops.push(await focusedName(page));
  }
  expect(stops).toEqual([
    "Switch to",
    "Switch organisation",
    "Overview",
    "Members",
    "Invitations",
    "Audit log",
    "All organisations",
    "Sign out",
    expect.stringMatching(/^New role for /),
  ]);

  // A dialog opened with Enter: focus starts on Cancel, Tab stays inside, Escape closes, focus returns to the opener.
  const opener = page.getByRole("button", { name: "Remove Alpha Viewer" });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Remove Alpha Viewer?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(() => {
      const el = document.activeElement;
      return el === document.body || el?.closest("dialog") !== null;
    });
    expect(inside, `Tab ${i + 1} stays inside the dialog`).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  // The member is still there: Escape cancels.
  await expect(page.getByRole("heading", { level: 2, name: "Alpha Viewer" })).toBeVisible();

  // Space on the Cancel button of a dialog closes it too.
  await opener.focus();
  await page.keyboard.press("Space");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Space"); // focus is on Cancel
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();

  // The switcher by keyboard: choosing an option in the list does not switch by itself, the button does.
  const select = page.getByLabel("Switch to");
  await select.focus();
  // Type-ahead picks the option without opening the list (the arrow keys open it on macOS, and the headless browser
  // does not draw that list, so type-ahead is what a keyboard user can do the same way on every platform).
  await page.keyboard.type("Org B");
  await expect(select).toHaveValue(state.orgs.beta.id);
  await expect(page.getByText("Organisation: Org Alpha")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Switch organisation" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Organisation: Org Beta")).toBeVisible();
  await expect(heading(page, "Members")).toBeFocused();
});
