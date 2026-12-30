// What a page from ANOTHER origin can do with a signed-in person's cookie, and what the session cookie looks like.
// `localhost:<port>` pages share cookies with each other (cookies ignore ports), so a page on the second origin below
// really does send the victim's session cookie: only the Origin / Sec-Fetch-Site checks of the proxy stand in the way.
import { newPassword, ProxyClient, VISITOR_HEADER } from "../support/api-client";
import { startOtherOrigin } from "../support/other-origin";
import { ANNOTATION_ALLOW_ORIGIN, expect, test } from "../support/fixtures";
import { heading, signInWithForm } from "../support/ui";

test("the session cookie: HttpOnly, SameSite Lax, host-only (no Domain); Secure is absent only because this is plain http", async ({
  openVisitor,
  state,
}) => {
  const visitor = await openVisitor({ label: "Beta Viewer" });
  const { page } = visitor;
  const signInAnswer = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/v1/auth/sign-in/email" && r.request().method() === "POST",
  );
  await signInWithForm(page, state.people.betaViewer.email, state.people.betaViewer.password);
  const answer = await signInAnswer;
  expect(answer.status()).toBe(200);

  // The header the proxy gave the browser.
  const setCookie = (await answer.headerValue("set-cookie")) ?? "";
  expect(setCookie).toMatch(/better-auth\.session_token=/);
  expect(setCookie).toMatch(/;\s*HttpOnly/i);
  expect(setCookie).toMatch(/;\s*SameSite=Lax/i);
  expect(setCookie, "no Domain attribute: the cookie is for this host only").not.toMatch(
    /;\s*Domain=/i,
  );
  expect(
    setCookie,
    "Secure is added in production (https); this run is http on localhost",
  ).not.toMatch(/;\s*Secure/i);
  expect(setCookie).toMatch(/;\s*Max-Age=\d+/i);

  // What the browser stored.
  await expect(heading(page, "Your organisations")).toBeVisible();
  const cookies = await visitor.context.cookies();
  const session = cookies.find((c) => c.name === "better-auth.session_token");
  expect(session, "the session cookie").toBeDefined();
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe("Lax");
  expect(session?.secure).toBe(false);
  expect(session?.domain, "host-only: no leading dot").toBe("localhost");
  expect(session?.path).toBe("/");
  expect(session?.expires ?? 0).toBeGreaterThan(Date.now() / 1000);
  // The page's own scripts cannot read it.
  expect(await page.evaluate(() => document.cookie)).toBe("");
  // It is the ONLY cookie.
  expect(cookies.map((c) => c.name)).toEqual(["better-auth.session_token"]);
});

test("a page on another origin cannot act with the cookie: cross-origin fetch, form post and GET are refused with 403 origin_not_allowed and change nothing", async ({
  openVisitor,
  state,
}) => {
  const other = await startOtherOrigin();
  try {
    test.info().annotations.push({ type: ANNOTATION_ALLOW_ORIGIN, description: other.origin });
    const alphaOrg = state.orgs.alpha.id;

    // What exists before: Alpha's invitations, seen by Alpha's Admin through the API.
    const admin = new ProxyClient(state.web);
    ProxyClient.expect(
      await admin.signIn(state.people.alphaAdmin.email, state.people.alphaAdmin.password),
      200,
      "sign in",
    );
    const countInvitations = async () =>
      ProxyClient.expect(
        await admin.call<{ invitations: unknown[] }>("GET", "/invitations?limit=100", {
          org: alphaOrg,
        }),
        200,
        "list invitations",
      ).invitations.length;
    const before = await countInvitations();

    // The victim is signed in (the cookie is in the browser) and visits a page of the other origin.
    const victim = await openVisitor({ label: "Alpha Admin (victim)" });
    await victim.loginAs(state.people.alphaAdmin);
    await victim.page.goto(`${other.origin}/attacker-page`);
    const target = `${state.web}/api/v1/invitations`;
    // How a cross-origin request of the attacker's page ended: the proxy's answer (a status), or the browser refusing to
    // hand the answer over (the proxy's answers say Cross-Origin-Resource-Policy same-origin, so for a no-cors fetch
    // Chromium reports the request as failed even though the proxy received it and refused it).
    const outcomeOf = (method: string, url: string) =>
      Promise.race([
        victim.page
          .waitForResponse((r) => r.url() === url && r.request().method() === method, {
            timeout: 10_000,
          })
          .then((r) => `status ${r.status()}`)
          .catch(() => null),
        victim.page
          .waitForEvent("requestfailed", {
            predicate: (r) => r.url() === url && r.method() === method,
            timeout: 10_000,
          })
          .then((r) => `failed ${r.failure()?.errorText ?? ""}`)
          .catch(() => null),
      ]);

    // 1. A "simple" cross-origin POST that needs no preflight (text/plain), with the cookie.
    const noCors = outcomeOf("POST", target);
    await victim.page.evaluate(async (url) => {
      await fetch(url, {
        method: "POST",
        mode: "no-cors",
        credentials: "include",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ email: "attacker.guest@example.test", role: "admin" }),
      }).catch(() => undefined);
    }, target);
    expect(await noCors, "the attacker's page never gets a success").toMatch(
      /^(status 403|failed .*BLOCKED_BY_RESPONSE)/,
    );

    // 2. A JSON POST: the browser must ask first (preflight); the proxy forwards no OPTIONS, so the request never happens.
    const blocked = await victim.page.evaluate(async (url) => {
      try {
        await fetch(url, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", "x-organization-id": "ignored" },
          body: "{}",
        });
        return "sent";
      } catch {
        return "blocked by the browser";
      }
    }, target);
    expect(blocked).toBe("blocked by the browser");

    // 3. A form post from the attacker's page (a top-level navigation with the cookie).
    const formAnswer = victim.page.waitForResponse(
      (r) => r.url() === target && r.request().method() === "POST",
      {
        timeout: 10_000,
      },
    );
    await victim.page.evaluate((url) => {
      const form = document.createElement("form");
      form.method = "POST";
      form.action = url;
      form.enctype = "text/plain";
      const field = document.createElement("input");
      field.type = "hidden";
      field.name = '{"email":"attacker.guest@example.test","role":"admin","pad":"';
      field.value = '"}';
      form.appendChild(field);
      document.body.appendChild(form);
      form.submit();
    }, target);
    const form = await formAnswer;
    expect(form.status()).toBe(403);
    expect((await form.json()).error.code).toBe("origin_not_allowed");

    // 4. A cross-origin GET with the cookie: the proxy refuses a cross-site or same-site GET too, so even a read that
    //    the browser would allow gets nothing.
    const me = `${state.web}/api/v1/me`;
    await victim.page.goto(`${other.origin}/attacker-page-2`);
    const readOutcome = outcomeOf("GET", me);
    await victim.page.evaluate(async (url) => {
      await fetch(url, { mode: "no-cors", credentials: "include" }).catch(() => undefined);
    }, me);
    expect(await readOutcome, "the attacker's page never reads the victim's profile").toMatch(
      /^(status 403|failed .*BLOCKED_BY_RESPONSE)/,
    );

    // Nothing changed.
    expect(await countInvitations()).toBe(before);

    // Direct requests (no browser), with the victim's real cookie: wrong, missing and cross-site are all refused,
    // and the right Origin works.
    const cookie = (await victim.context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
    const base: Record<string, string> = {
      cookie,
      "content-type": "application/json",
      "x-organization-id": alphaOrg,
      [VISITOR_HEADER]: victim.ip ?? "",
    };
    const post = (extra: Record<string, string>) =>
      fetch(target, {
        method: "POST",
        headers: { ...base, ...extra },
        body: JSON.stringify({
          email: `probe.${newPassword().slice(0, 8).toLowerCase()}@example.test`,
          role: "viewer",
        }),
      });
    for (const [what, headers] of [
      ["a different origin", { origin: other.origin }],
      ["no Origin at all", {}],
      ["the literal origin null", { origin: "null" }],
      [
        "the right origin but declared cross-site",
        { origin: state.web, "sec-fetch-site": "cross-site" },
      ],
      [
        "the right origin but declared same-site",
        { origin: state.web, "sec-fetch-site": "same-site" },
      ],
    ] as const) {
      const reply = await post(headers);
      expect(reply.status, what).toBe(403);
      expect(((await reply.json()) as { error: { code: string } }).error.code, what).toBe(
        "origin_not_allowed",
      );
    }
    expect(await countInvitations()).toBe(before);
    const good = await post({ origin: state.web, "sec-fetch-site": "same-origin" });
    expect(good.status, "the right Origin works").toBe(201);
    expect(await countInvitations()).toBe(before + 1);
  } finally {
    await other.close();
  }
});
