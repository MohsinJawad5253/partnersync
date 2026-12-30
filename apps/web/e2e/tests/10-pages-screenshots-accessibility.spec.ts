// EVERY page and state of the app, in the light and the dark colour scheme and at both viewports (desktop 1280x800 and a
// 390x844 phone): a screenshot of each (made-up data only, saved outside the repository), an axe-core scan that fails on
// serious or critical violations, and, on the phone, the layout rules: no horizontal scroll at 360 and 390 px and touch
// targets of at least 44 px for buttons, fields and navigation links.
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { inviteNewPerson, newEmail, ProxyClient } from "../support/api-client";
import { expect, test, type Visitor, type VisitorOptions } from "../support/fixtures";
import type { E2eState } from "../support/state";
import { enterOrg, goToPage, heading, memberCard } from "../support/ui";

interface Ctx {
  state: E2eState;
  open(options?: VisitorOptions): Promise<Visitor>;
}

async function signedIn(ctx: Ctx, email: string, password: string): Promise<ProxyClient> {
  const client = new ProxyClient(ctx.state.web);
  ProxyClient.expect(await client.signIn(email, password), 200, "sign in");
  return client;
}

const alphaAdminClient = (ctx: Ctx) =>
  signedIn(ctx, ctx.state.people.alphaAdmin.email, ctx.state.people.alphaAdmin.password);
const betaAdminClient = (ctx: Ctx) =>
  signedIn(ctx, ctx.state.people.betaAdmin.email, ctx.state.people.betaAdmin.password);

async function adminOf(ctx: Ctx, page: "Members" | "Invitations" | "Audit log"): Promise<Page> {
  const admin = await ctx.open({ label: "Alpha Admin" });
  await admin.loginAs(ctx.state.people.alphaAdmin);
  await enterOrg(admin.page, "Org Alpha");
  await goToPage(admin.page, page, page);
  return admin.page;
}

interface PageSpec {
  id: string;
  title: string;
  /** Gets the app into this state, for one visitor, and returns that visitor's page. */
  setUp(ctx: Ctx): Promise<Page>;
  /** A modal dialog is shot as the window shows it. */
  fullPage?: boolean;
}

const SPECS: PageSpec[] = [
  {
    id: "01-sign-in",
    title: "sign in",
    async setUp(ctx) {
      const visitor = await ctx.open();
      await visitor.page.goto("/sign-in");
      await expect(heading(visitor.page, "Sign in")).toBeVisible();
      return visitor.page;
    },
  },
  {
    id: "02-sign-up-from-invitation",
    title: "sign up from an invitation",
    async setUp(ctx) {
      const admin = await alphaAdminClient(ctx);
      const made = ProxyClient.expect(
        await admin.call<{ token: string }>("POST", "/invitations", {
          org: ctx.state.orgs.alpha.id,
          body: { email: newEmail("new.person"), role: "program_manager" },
        }),
        201,
        "create invitation",
      );
      const visitor = await ctx.open();
      await visitor.page.goto(`/sign-up#${made.token}`);
      await expect(visitor.page.getByText("You are invited to")).toBeVisible();
      return visitor.page;
    },
  },
  {
    id: "03-invitation-signed-out",
    title: "invitation, not signed in",
    async setUp(ctx) {
      const admin = await alphaAdminClient(ctx);
      const made = ProxyClient.expect(
        await admin.call<{ token: string }>("POST", "/invitations", {
          org: ctx.state.orgs.alpha.id,
          body: { email: newEmail("new.person"), role: "viewer" },
        }),
        201,
        "create invitation",
      );
      const visitor = await ctx.open();
      await visitor.page.goto(`/invite#${made.token}`);
      await expect(visitor.page.getByRole("button", { name: "Create an account" })).toBeVisible();
      return visitor.page;
    },
  },
  {
    id: "04-accept-invitation",
    title: "accept an invitation (signed in)",
    async setUp(ctx) {
      const alpha = await alphaAdminClient(ctx);
      const person = await inviteNewPerson(alpha, ctx.state.orgs.alpha.id, {
        name: "Accepting Anna",
        emailLabel: "accepting.anna",
        role: "viewer",
      });
      const beta = await betaAdminClient(ctx);
      const made = ProxyClient.expect(
        await beta.call<{ token: string }>("POST", "/invitations", {
          org: ctx.state.orgs.beta.id,
          body: { email: person.email, role: "viewer" },
        }),
        201,
        "invite to Org Beta",
      );
      const visitor = await ctx.open({ label: "Accepting Anna" });
      await visitor.loginAs(person);
      await visitor.page.goto(`/invite#${made.token}`);
      await expect(visitor.page.getByRole("button", { name: "Accept invitation" })).toBeVisible();
      return visitor.page;
    },
  },
  {
    id: "05-reset-password",
    title: "reset password",
    async setUp(ctx) {
      const alpha = await alphaAdminClient(ctx);
      const person = await inviteNewPerson(alpha, ctx.state.orgs.alpha.id, {
        name: "Resetting Rosa",
        emailLabel: "resetting.rosa",
        role: "viewer",
      });
      const made = ProxyClient.expect(
        await alpha.call<{ token: string }>("POST", `/members/${person.userId}/reset-links`, {
          org: ctx.state.orgs.alpha.id,
          body: {},
        }),
        201,
        "create reset link",
      );
      const visitor = await ctx.open();
      await visitor.page.goto(`/reset#${made.token}`);
      await expect(visitor.page.getByLabel("New password", { exact: true })).toBeVisible();
      return visitor.page;
    },
  },
  {
    id: "06-organisation-picker",
    title: "organisation picker",
    async setUp(ctx) {
      const admin = await ctx.open({ label: "Alpha Admin" });
      await admin.loginAs(ctx.state.people.alphaAdmin);
      await admin.page.goto("/orgs");
      await expect(heading(admin.page, "Your organisations")).toBeVisible();
      await expect(admin.page.getByRole("button", { name: "Open Org Beta" })).toBeVisible();
      return admin.page;
    },
  },
  {
    id: "07-organisation-switcher",
    title: "organisation switcher (focused)",
    async setUp(ctx) {
      const admin = await ctx.open({ label: "Alpha Admin" });
      await admin.loginAs(ctx.state.people.alphaAdmin);
      await enterOrg(admin.page, "Org Alpha");
      await admin.page.getByLabel("Switch to").focus();
      return admin.page;
    },
  },
  {
    id: "08-overview",
    title: "overview",
    async setUp(ctx) {
      const admin = await ctx.open({ label: "Alpha Admin" });
      await admin.loginAs(ctx.state.people.alphaAdmin);
      await enterOrg(admin.page, "Org Alpha");
      return admin.page;
    },
  },
  {
    id: "09-members",
    title: "members",
    async setUp(ctx) {
      const page = await adminOf(ctx, "Members");
      await expect(page.getByRole("heading", { level: 2, name: "Alpha Viewer" })).toBeVisible();
      return page;
    },
  },
  {
    id: "10-confirm-dialog",
    title: "confirmation dialog",
    fullPage: false,
    async setUp(ctx) {
      const page = await adminOf(ctx, "Members");
      await memberCard(page, "Alpha Viewer")
        .getByRole("button", { name: "Remove Alpha Viewer" })
        .click();
      await expect(page.getByRole("dialog", { name: "Remove Alpha Viewer?" })).toBeVisible();
      return page;
    },
  },
  {
    id: "11-invitations-copy-once-link",
    title: "invitations, with the link shown once",
    async setUp(ctx) {
      const page = await adminOf(ctx, "Invitations");
      await page.getByLabel("Email address").fill(newEmail("made.up.guest"));
      await page.getByLabel("Role", { exact: true }).selectOption({ label: "Finance" });
      await page.getByRole("button", { name: "Create invitation" }).click();
      await expect(page.getByText("This link is shown only once.")).toBeVisible();
      return page;
    },
  },
  {
    id: "12-audit-log",
    title: "audit log",
    async setUp(ctx) {
      const page = await adminOf(ctx, "Audit log");
      await expect(page.getByRole("list", { name: "Audit entries" })).toBeVisible();
      return page;
    },
  },
  {
    id: "13-no-permission",
    title: "no permission (Viewer opens Members)",
    async setUp(ctx) {
      const viewer = await ctx.open({ label: "Alpha Viewer" });
      await viewer.loginAs(ctx.state.people.alphaViewer);
      await enterOrg(viewer.page, "Org Alpha");
      await viewer.page.goto("/members");
      await expect(
        viewer.page.getByText("You do not have permission to see this page."),
      ).toBeVisible();
      return viewer.page;
    },
  },
  {
    id: "14-error-state",
    title: "error state (the server fails)",
    async setUp(ctx) {
      const admin = await ctx.open({ label: "Alpha Admin" });
      await admin.loginAs(ctx.state.people.alphaAdmin);
      await enterOrg(admin.page, "Org Alpha");
      await admin.page.route("**/api/v1/members", (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "internal", message: "made up", requestId: "r-1" },
          }),
        }),
      );
      await goToPage(admin.page, "Members", "Members");
      await expect(admin.page.getByRole("button", { name: "Try again" })).toBeVisible();
      return admin.page;
    },
  },
  {
    id: "15-page-not-found",
    title: "page not found",
    async setUp(ctx) {
      const visitor = await ctx.open();
      await visitor.page.goto("/there-is-no-such-page");
      await expect(visitor.page.getByRole("heading", { level: 1 })).toBeVisible();
      return visitor.page;
    },
  },
];

/** Layout problems of the page as it is now: horizontal scroll and targets smaller than 44 px. */
async function layoutProblems(page: Page, checkTargets: boolean): Promise<string[]> {
  return page.evaluate((withTargets) => {
    const problems: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) {
      problems.push(
        `horizontal scroll: content ${root.scrollWidth}px in a ${root.clientWidth}px window`,
      );
    }
    if (!withTargets) return problems;
    const selector =
      "button, input:not([type=hidden]), select, textarea, a.button, a.nav-link, summary";
    for (const element of document.querySelectorAll<HTMLElement>(selector)) {
      if (element.closest(".skip-link") !== null || element.classList.contains("skip-link"))
        continue;
      if (element.closest("[hidden], [inert]") !== null) continue;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width === 0 || rect.height === 0 || style.visibility === "hidden") continue;
      if (element.classList.contains("link-button")) continue; // a link-styled button inside a sentence
      if (rect.width < 43.5 || rect.height < 43.5) {
        const name = (element.getAttribute("aria-label") ?? element.textContent ?? element.tagName)
          .trim()
          .slice(0, 40);
        problems.push(
          `${element.tagName.toLowerCase()} "${name}" is ${Math.round(rect.width)}x${Math.round(rect.height)}px`,
        );
      }
    }
    return problems;
  }, checkTargets);
}

for (const spec of SPECS) {
  test(`page: ${spec.title}`, async ({ openVisitor, state, shot }, testInfo) => {
    const page = await spec.setUp({ state, open: openVisitor });
    const phone = testInfo.project.name === "phone";

    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const scan = await new AxeBuilder({ page }).analyze();
      const serious = scan.violations
        .filter((v) => v.impact === "serious" || v.impact === "critical")
        .map(
          (v) =>
            `${v.impact}: ${v.id}: ${v.help} (${v.nodes.length} element(s), e.g. ${v.nodes[0]?.target.join(" ")})`,
        );
      const minor = scan.violations.filter(
        (v) => v.impact !== "serious" && v.impact !== "critical",
      );
      for (const v of minor) {
        testInfo.annotations.push({
          type: `axe ${v.impact ?? ""} (${scheme})`,
          description: `${v.id}: ${v.help}`,
        });
      }
      expect(serious, `axe, ${scheme} colour scheme`).toEqual([]);
      await shot(page, spec.id, { scheme, fullPage: spec.fullPage ?? true });
    }
    await page.emulateMedia({ colorScheme: "light" });

    // Layout: no horizontal scroll at the project's width (and at 360 on the phone), 44 px targets on the phone.
    expect(await layoutProblems(page, phone), `layout at ${page.viewportSize()?.width}px`).toEqual(
      [],
    );
    if (phone) {
      await page.setViewportSize({ width: 360, height: 800 });
      expect(await layoutProblems(page, true), "layout at 360px").toEqual([]);
      await page.setViewportSize({ width: 390, height: 844 });
    }
  });
}
