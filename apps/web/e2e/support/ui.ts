// Small helpers that drive the pages the way a person does (labels, roles and visible text, never CSS selectors).
import { expect, type Locator, type Page } from "@playwright/test";

export const SELECTED_ORG_KEY = "partnersync.selected-org";

export function heading(page: Page, name: string | RegExp): Locator {
  return page.getByRole("heading", { level: 1, name });
}

/** The page's main region. Messages are also copied to a visually hidden live region, so look for text in here. */
export function main(page: Page): Locator {
  return page.locator("#main-content");
}

export async function signInWithForm(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/sign-in");
  await expect(heading(page, "Sign in")).toBeVisible();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** From the picker: opens an organisation by name and waits for its overview. */
export async function enterOrg(page: Page, orgName: string): Promise<void> {
  await page.goto("/orgs");
  await expect(heading(page, "Your organisations")).toBeVisible();
  await page.getByRole("button", { name: `Open ${orgName}` }).click();
  await expect(heading(page, "Overview")).toBeVisible();
  await expect(page.getByText(`Organisation: ${orgName}`)).toBeVisible();
}

export async function goToPage(page: Page, linkName: string, headingName: string): Promise<void> {
  await page
    .getByRole("navigation", { name: "Pages of this organisation" })
    .getByRole("link", { name: linkName })
    .click();
  await expect(heading(page, headingName)).toBeVisible();
}

/** The member's card on the members page, found by the heading with the person's name. */
export function memberCard(page: Page, name: string): Locator {
  return page
    .getByRole("list", { name: "Members" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { level: 2, name }) });
}

/** The "Role" value of a member card (the second item of its details list: email, role, joined). */
export function roleOf(card: Locator): Locator {
  return card.locator("dd").nth(1);
}

/** The made-up link shown ONCE in the copy-once panel, read from its read-only field. */
export async function shownLink(page: Page): Promise<string> {
  const field = page.getByRole("textbox", { name: /^The (invitation link|password reset link)$/ });
  await expect(field).toBeVisible();
  return field.inputValue();
}

/** Opens an Admin's page with the organisation chosen. */
export async function openAdminPage(
  page: Page,
  orgName: string,
  linkName: string,
  headingName: string,
): Promise<void> {
  await enterOrg(page, orgName);
  await goToPage(page, linkName, headingName);
}
