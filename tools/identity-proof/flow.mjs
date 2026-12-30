// The identity flow through the real API application (P1-13): the same Express app, Better Auth configuration and routes
// that production runs (`composeApp` from apps/api), served on a local port of THIS process and called with `fetch`. The
// database behind it is the project under test, reached through ONE pooler mode (the pools are the ones composeApp
// builds: the app role and the auth role).
//
// The flow follows the product's own rules: sign-up is by invitation (SIGNUP_MODE=invitation), the first Admin of each
// organisation comes from the owner's bootstrap script, and everything after that goes over HTTP: sign in, bearer and
// cookie sessions, an invitation, sign-up with it, accept, isolation between two organisations, a role change, removal
// followed by 404, the last-Admin refusal and a revoked session. Statuses and counts are printed; no body, token, cookie
// or email ever is.
import { InjectedFailure } from "./inject.mjs";
import { describeError } from "./report.mjs";

export const ORIGIN = "https://app.proof.example.test";

/** `name=value` pairs of every Set-Cookie line that is not an expired deletion, joined as a Cookie header. */
export function cookieHeader(setCookie) {
  const jar = new Map();
  for (const line of setCookie ?? []) {
    const [pair = "", ...attrs] = line.split(";").map((s) => s.trim());
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const name = pair.slice(0, eq);
    const expired = attrs.some((a) => /^max-age=0$/i.test(a));
    if (expired || pair.slice(eq + 1) === "") jar.delete(name);
    else jar.set(name, pair.slice(eq + 1));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const cookieValues = (header) =>
  header
    .split(";")
    .map((p) => p.trim().split("=").slice(1).join("="))
    .filter(Boolean);

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
}

/**
 * ctx: { report, label, app, orgA, orgB, adminA, adminB, invitee, orgAName, register, inject }
 * adminA, adminB, invitee: { id (invitee: set during the flow), email, password, name }
 */
export async function apiFlow(ctx) {
  const { report, label, app, orgA, orgB, adminA, adminB, invitee, register, inject } = ctx;
  const name = (text) => `${text} [${label}]`;
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, { bearer, cookie, org, body, headers = {} } = {}) => {
    const h = { origin: ORIGIN, ...headers };
    if (body !== undefined) h["content-type"] = "application/json";
    if (bearer) h.authorization = `Bearer ${bearer}`;
    if (cookie) h.cookie = cookie;
    if (org) h["x-organization-id"] = org;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    const json = parseJson(text);
    return { status: res.status, json, headers: res.headers, cookies: res.headers.getSetCookie() };
  };
  const errorCode = (r) => r.json?.error?.code ?? r.json?.code ?? null;

  const session = (r) => {
    const bearer = r.headers.get("set-auth-token") ?? "";
    const cookie = cookieHeader(r.cookies);
    register(bearer, ...cookieValues(cookie), r.json?.token);
    return { bearer, cookie };
  };

  try {
    // ---- sign in -------------------------------------------------------------------------------------------------
    const inA = await call("POST", "/v1/auth/sign-in/email", {
      body: { email: adminA.email, password: adminA.password },
    });
    const sA = session(inA);
    const inB = await call("POST", "/v1/auth/sign-in/email", {
      body: { email: adminB.email, password: adminB.password },
    });
    const sB = session(inB);
    const signedIn =
      inA.status === 200 &&
      inB.status === 200 &&
      Boolean(sA.bearer) &&
      Boolean(sA.cookie) &&
      Boolean(sB.bearer);
    report.check(
      name(
        "sign-in (Better Auth as the auth role) works for both Admins and returns a bearer token and a cookie",
      ),
      signedIn,
      `${inA.status} and ${inB.status}`,
    );
    if (!signedIn) return;
    const wrong = await call("POST", "/v1/auth/sign-in/email", {
      body: { email: adminA.email, password: `${adminA.password}-wrong` },
    });
    report.check(
      name("a wrong password is refused with 401 and no token"),
      wrong.status === 401 && !wrong.headers.get("set-auth-token"),
      String(wrong.status),
    );

    // ---- sessions: bearer, cookie, revoked ------------------------------------------------------------------------
    const byBearer = await call("GET", "/v1/auth/get-session", { bearer: sA.bearer });
    const byCookie = await call("GET", "/v1/auth/get-session", { cookie: sA.cookie });
    const forged = await call("GET", "/v1/auth/get-session", {
      bearer: `${sA.bearer.slice(0, -2)}xx`,
    });
    report.check(
      name(
        "get-session works with the bearer token and with the cookie, and refuses a tampered bearer token",
      ),
      byBearer.json?.user?.id === adminA.id &&
        byCookie.json?.user?.id === adminA.id &&
        forged.json?.user == null,
      `${byBearer.status}, ${byCookie.status}, ${forged.status}`,
    );

    // ---- organisations and the header ----------------------------------------------------------------------------
    const mine = await call("GET", "/v1/organizations", { bearer: sA.bearer });
    const orgsA = mine.json?.organizations ?? [];
    report.check(
      name("GET /v1/organizations (list_my_memberships) shows organization A only, as Admin"),
      mine.status === 200 &&
        orgsA.length === 1 &&
        orgsA[0]?.id === orgA &&
        orgsA[0]?.role === "admin",
      String(mine.status),
    );
    const own = await call("GET", "/v1/organization", { bearer: sA.bearer, org: orgA });
    const foreign = await call("GET", "/v1/organization", { bearer: sA.bearer, org: orgB });
    const nowhere = await call("GET", "/v1/organization", {
      bearer: sA.bearer,
      org: "00000000-0000-4000-8000-000000000000",
    });
    report.check(
      name(
        "the Admin of A reads A (200) and gets the same 404 for B and for an organisation that does not exist",
      ),
      own.status === 200 &&
        foreign.status === 404 &&
        nowhere.status === 404 &&
        errorCode(foreign) === errorCode(nowhere),
      `${own.status}, ${foreign.status}, ${nowhere.status}`,
    );

    // ---- invitation: create, preview, sign up, accept ---------------------------------------------------------------
    const made = await call("POST", "/v1/invitations", {
      bearer: sA.bearer,
      org: orgA,
      body: { email: invitee.email, role: "viewer" },
    });
    const token = made.json?.token ?? "";
    register(token);
    report.check(
      name("the Admin creates an invitation (201) and the token is returned once"),
      made.status === 201 && token.length >= 40,
      String(made.status),
    );
    inject("after-invite");
    const preview = await call("POST", "/v1/invitations/preview", { body: { token } });
    const badPreview = await call("POST", "/v1/invitations/preview", {
      body: { token: `${token}x` },
    });
    report.check(
      name(
        "preview (public) shows the organisation and a masked address for the real token, and 404 for a wrong one",
      ),
      preview.status === 200 &&
        preview.json?.organizationName === ctx.orgAName &&
        String(preview.json?.maskedEmail ?? "").includes("***") &&
        badPreview.status === 404,
      `${preview.status}, ${badPreview.status}`,
    );
    const noToken = await call("POST", "/v1/auth/sign-up/email", {
      body: { name: invitee.name, email: invitee.email, password: invitee.password },
    });
    report.check(
      name("sign-up without an invitation is refused (invitation mode) and creates no user"),
      noToken.status === 400,
      String(noToken.status),
    );
    const up = await call("POST", "/v1/auth/sign-up/email", {
      headers: { "x-invitation-token": token },
      body: { name: invitee.name, email: invitee.email, password: invitee.password },
    });
    const sI = session(up);
    invitee.id = up.json?.user?.id ?? "";
    report.check(
      name(
        "sign-up with the invitation creates the person and a session (Better Auth writes as the auth role)",
      ),
      up.status === 200 && Boolean(invitee.id) && Boolean(sI.bearer),
      String(up.status),
    );
    if (!invitee.id) return;
    const before = await call("GET", "/v1/organization", { bearer: sI.bearer, org: orgA });
    const wrongPerson = await call("POST", "/v1/invitations/accept", {
      bearer: sB.bearer,
      body: { token },
    });
    const accept = await call("POST", "/v1/invitations/accept", {
      bearer: sI.bearer,
      body: { token },
    });
    report.check(
      name(
        "before accepting the person is a stranger to A (404); another person's accept is refused; the invitee's accept works",
      ),
      before.status === 404 &&
        wrongPerson.status === 403 &&
        accept.status === 200 &&
        accept.json?.organizationId === orgA &&
        accept.json?.role === "viewer",
      `${before.status}, ${wrongPerson.status}, ${accept.status}`,
    );
    inject("after-accept");

    // ---- isolation between the two organisations -----------------------------------------------------------------
    const iOrgs = await call("GET", "/v1/organizations", { bearer: sI.bearer });
    const iOwn = await call("GET", "/v1/organization", { bearer: sI.bearer, org: orgA });
    const iForeign = await call("GET", "/v1/organization", { bearer: sI.bearer, org: orgB });
    const iMembers = await call("GET", "/v1/members", { bearer: sI.bearer, org: orgA });
    report.check(
      name(
        "the new member sees A only as Viewer: B is 404, and the member list is 403 (no permission)",
      ),
      iOrgs.json?.organizations?.length === 1 &&
        iOrgs.json.organizations[0]?.id === orgA &&
        iOwn.status === 200 &&
        iOwn.json?.role === "viewer" &&
        iForeign.status === 404 &&
        iMembers.status === 403,
      `${iOwn.status}, ${iForeign.status}, ${iMembers.status}`,
    );
    const membersA = await call("GET", "/v1/members", { bearer: sA.bearer, org: orgA });
    const membersB = await call("GET", "/v1/members", { bearer: sB.bearer, org: orgB });
    const idsA = new Set((membersA.json?.members ?? []).map((m) => m.userId));
    const idsB = new Set((membersB.json?.members ?? []).map((m) => m.userId));
    const crossList = await call("GET", "/v1/members", { bearer: sA.bearer, org: orgB });
    report.check(
      name("each Admin lists only their own organisation's members; A's Admin listing B is 404"),
      idsA.size === 2 &&
        idsA.has(adminA.id) &&
        idsA.has(invitee.id) &&
        idsB.size === 1 &&
        idsB.has(adminB.id) &&
        crossList.status === 404,
      `${idsA.size} and ${idsB.size} members, ${crossList.status}`,
    );
    const roleCross = await call("PATCH", `/v1/members/${adminB.id}`, {
      bearer: sA.bearer,
      org: orgA,
      body: { role: "viewer" },
    });
    const delCrossA = await call("DELETE", `/v1/members/${adminB.id}`, {
      bearer: sA.bearer,
      org: orgA,
    });
    const delCrossB = await call("DELETE", `/v1/members/${adminB.id}`, {
      bearer: sA.bearer,
      org: orgB,
    });
    const stillB = await call("GET", "/v1/members", { bearer: sB.bearer, org: orgB });
    report.check(
      name(
        "A's Admin cannot change or remove B's Admin, with either header (all 404), and B is unchanged",
      ),
      roleCross.status === 404 &&
        delCrossA.status === 404 &&
        delCrossB.status === 404 &&
        stillB.json?.members?.length === 1 &&
        stillB.json.members[0]?.role === "admin",
      `${roleCross.status}, ${delCrossA.status}, ${delCrossB.status}`,
    );
    const auditA = await call("GET", "/v1/audit-log", { bearer: sA.bearer, org: orgA });
    const auditB = await call("GET", "/v1/audit-log", { bearer: sB.bearer, org: orgB });
    const itemsA = auditA.json?.items ?? [];
    const itemsB = auditB.json?.items ?? [];
    const actionsA = new Set(itemsA.map((i) => i.action));
    const shared = itemsA.filter((i) => itemsB.some((j) => j.id === i.id));
    report.check(
      name(
        "the audit log of each organisation holds only its own rows, and A's shows the invitation and the new member",
      ),
      auditA.status === 200 &&
        auditB.status === 200 &&
        shared.length === 0 &&
        actionsA.has("invitation.created") &&
        actionsA.has("invitation.accepted") &&
        itemsB.every((i) => i.action !== "invitation.created"),
      `${itemsA.length} and ${itemsB.length} rows`,
    );
    const invA = await call("GET", "/v1/invitations", { bearer: sA.bearer, org: orgA });
    const invB = await call("GET", "/v1/invitations", { bearer: sB.bearer, org: orgB });
    report.check(
      name("the invitation list shows A's accepted invitation and nothing in B"),
      invA.json?.invitations?.length === 1 &&
        invA.json.invitations[0]?.status === "accepted" &&
        invB.json?.invitations?.length === 0,
    );

    // ---- role change, the last Admin, removal --------------------------------------------------------------------
    const promote = await call("PATCH", `/v1/members/${invitee.id}`, {
      bearer: sA.bearer,
      org: orgA,
      body: { role: "finance" },
    });
    const nowFinance = await call("GET", "/v1/organization", { bearer: sI.bearer, org: orgA });
    report.check(
      name(
        "the Admin changes a role (200) and the member's very next request shows it (no caching)",
      ),
      promote.status === 200 && nowFinance.json?.role === "finance",
      `${promote.status}, ${nowFinance.status}`,
    );
    const lastAdmin = await call("DELETE", `/v1/members/${adminA.id}`, {
      bearer: sA.bearer,
      org: orgA,
    });
    report.check(
      name("removing the only Admin is refused with 409 last_admin"),
      lastAdmin.status === 409 && errorCode(lastAdmin) === "last_admin",
      `${lastAdmin.status} ${errorCode(lastAdmin)}`,
    );
    const meBefore = await call("GET", "/v1/me", { bearer: sI.bearer });
    const removed = await call("DELETE", `/v1/members/${invitee.id}`, {
      bearer: sA.bearer,
      org: orgA,
    });
    const afterRemoval = await call("GET", "/v1/organization", { bearer: sI.bearer, org: orgA });
    const afterOrgs = await call("GET", "/v1/organizations", { bearer: sI.bearer });
    report.check(
      name(
        "after removal the person's next request to A is 404 and they belong to no organisation (but still sign in)",
      ),
      meBefore.status === 200 &&
        removed.status === 204 &&
        afterRemoval.status === 404 &&
        afterOrgs.status === 200 &&
        afterOrgs.json?.organizations?.length === 0,
      `${removed.status}, ${afterRemoval.status}, ${afterOrgs.status}`,
    );
    inject("after-removal");

    // ---- revoked session -----------------------------------------------------------------------------------------
    const out = await call("POST", "/v1/auth/sign-out", { bearer: sI.bearer });
    const meAfter = await call("GET", "/v1/me", { bearer: sI.bearer });
    const oldCookie = await call("GET", "/v1/auth/get-session", { cookie: sI.cookie });
    const adminStill = await call("GET", "/v1/me", { bearer: sA.bearer });
    report.check(
      name(
        "after sign-out the old bearer token is refused (401), the old cookie gives no session, and other sessions still work",
      ),
      out.status === 200 &&
        meAfter.status === 401 &&
        oldCookie.json?.user == null &&
        adminStill.status === 200,
      `${out.status}, ${meAfter.status}, ${adminStill.status}`,
    );
  } catch (error) {
    if (error instanceof InjectedFailure) throw error;
    report.check(
      name("the identity flow ran without an unexpected error"),
      false,
      describeError(error),
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
}
