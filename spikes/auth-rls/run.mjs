// P1-01 spike. THROWAWAY: never import this from apps/ or packages/.
// Usage: node run.mjs [--regenerate] | node run.mjs --cleanup
// Exit code 0 only if acceptance items 1 to 6 all print PASS.
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { ADMIN_DB_URL, DIRECT_MODE, PGB_PORT, HOST, url } from "./config.mjs";
import { applySql, cleanup, setupDatabase } from "./db.mjs";
import { bootInstance, createReporter, http, randomSecret } from "./harness.mjs";
import { oneShot, tryQuery } from "./pgutil.mjs";
import { createSink } from "./sink.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const args = process.argv.slice(2);

if (args.includes("--cleanup")) {
  const { dropped, kept } = await cleanup();
  console.log(
    `cleanup: database spike_auth dropped. roles dropped: ${dropped.join(", ") || "none"}`,
  );
  if (kept.length)
    console.log(`cleanup: roles kept because other databases still use them: ${kept.join(", ")}`);
  process.exit(0);
}

const sink = createSink();
sink.installConsole();
const rep = createReporter(sink);
const stats = { queries: [] };
const secret = randomSecret();
const instances = [];
const sql = (file) => readFileSync(join(here, "sql", file), "utf8");
const sha256b64u = (s) => createHash("sha256").update(s).digest("base64url");

// ---------------------------------------------------------------- preflight
async function pgbouncerReachable() {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port: PGB_PORT });
    s.setTimeout(2000);
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
    s.once("timeout", () => (s.destroy(), resolve(false)));
  });
}
if (!DIRECT_MODE && !(await pgbouncerReachable())) {
  console.error(
    `PgBouncer is not reachable at ${HOST}:${PGB_PORT}. Start it as shown in README.md, then run again.`,
  );
  process.exit(2);
}

// Canary: the log scanner must catch a token it knows about, otherwise "no token in logs" proves nothing.
const canarySink = createSink();
const canary = `canary-${randomBytes(12).toString("hex")}`;
canarySink.register("canary", canary);
canarySink.quiet(`something logged a value ${canary} by mistake`);
const canaryWorks = canarySink.finalScan() === 1;

const R = {}; // facts collected for the summary lines

try {
  // ------------------------------------------------------------ item 1: roles, generated SQL, no CREATE
  rep.begin(1, "Better Auth as partnersync_auth in ps_auth, from reviewed generate SQL");
  await setupDatabase();
  rep.info("database spike_auth and roles created (superuser URL used only for this)");
  if (!DIRECT_MODE) {
    // PgBouncer being up is not enough: it must also reach Postgres (auth_query uses pgbouncer_auth).
    let lastError = "";
    for (let i = 0; i < 4; i++) {
      lastError = await oneShot(url("partnersync_auth", { pooled: true }), (c) =>
        c.query("select 1"),
      ).then(
        () => "",
        (e) => e.message,
      );
      if (!lastError) break;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    if (lastError) {
      console.error(
        `ENVIRONMENT PROBLEM, not a spike result: PgBouncer on ${HOST}:${PGB_PORT} answers but cannot serve a connection: ${lastError}`,
      );
      console.error("Fix the PgBouncer container (see README.md), then run again. Exit code 2.");
      process.exit(2);
    }
    rep.info(
      "PgBouncer answers and reaches Postgres (login as partnersync_auth through port 6432)",
    );
  }

  const generated = join(mkdtempSync(join(tmpdir(), "spike-gen-")), "out.sql");
  const target = args.includes("--regenerate")
    ? join(here, "sql", "001_better_auth.generated.sql")
    : generated;
  const cliPath = join(here, "node_modules", "auth", "dist", "index.mjs");
  const gen = await run(
    process.execPath,
    [cliPath, "generate", "--config", "auth.config.mjs", "--output", target, "-y"],
    {
      cwd: here,
      env: { ...process.env, BETTER_AUTH_TELEMETRY: "0", NO_COLOR: "1" },
      timeout: 120000,
    },
  );
  rep.assert(
    /generated successfully/i.test(gen.stdout + gen.stderr),
    "CLI `auth generate` ran (auth@1.7.32) and reported success",
  );
  const committed = sql("001_better_auth.generated.sql");
  rep.assert(
    readFileSync(target, "utf8") === committed,
    "committed sql/001_better_auth.generated.sql is exactly what `generate` prints now",
  );
  rmSync(dirname(generated), { recursive: true, force: true });
  rep.assert(
    /create table "ps_auth"\."user"/.test(committed) && /"ps_auth"\."verification"/.test(committed),
    "generated SQL creates user, session, account, verification in ps_auth",
  );

  await applySql("spike_migrator", committed);
  await applySql("spike_migrator", sql("002_grants.sql"));
  rep.info(
    "applied 001 (generated) and 002 (hand-written grants) as spike_migrator, directly (no Better Auth migrate)",
  );

  const admin = new pg.Client({ connectionString: ADMIN_DB_URL });
  await admin.connect();
  const q = async (text, params) => (await admin.query(text, params)).rows;

  const tables = await q(
    "select tablename, tableowner from pg_tables where schemaname = 'ps_auth' order by 1",
  );
  rep.assert(
    tables.map((t) => t.tablename).join(",") === "account,session,user,verification",
    `tables in ps_auth: ${tables.map((t) => t.tablename).join(", ")}`,
  );
  rep.assert(
    tables.every((t) => t.tableowner === "spike_migrator"),
    "all tables owned by spike_migrator (separate migration role)",
  );
  const schemaOwner = (
    await q("select nspowner::regrole::text as o from pg_namespace where nspname = 'ps_auth'")
  )[0].o;
  rep.assert(schemaOwner === "spike_migrator", "schema ps_auth owned by spike_migrator");

  const role = (
    await q(
      "select rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication from pg_roles where rolname = 'partnersync_auth'",
    )
  )[0];
  rep.assert(
    role.rolcanlogin &&
      !role.rolsuper &&
      !role.rolcreaterole &&
      !role.rolcreatedb &&
      !role.rolbypassrls &&
      !role.rolreplication,
    "partnersync_auth: LOGIN, not superuser, no CREATEROLE/CREATEDB/BYPASSRLS/REPLICATION",
  );
  const createPriv = await q(
    `select n.nspname, has_schema_privilege('partnersync_auth', n.oid, 'CREATE') as can_create
       from pg_namespace n where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'`,
  );
  rep.assert(
    createPriv.every((r) => !r.can_create),
    `no CREATE on any schema (checked: ${createPriv.map((r) => r.nspname).join(", ")})`,
  );
  rep.assert(
    (await q("select has_database_privilege('partnersync_auth', 'spike_auth', 'CREATE') as c"))[0]
      .c === false,
    "no CREATE on the database (cannot create schemas)",
  );
  rep.assert(
    (
      await q(
        "select count(*)::int as n from pg_class where relowner = 'partnersync_auth'::regrole",
      )
    )[0].n === 0,
    "partnersync_auth owns no objects",
  );
  rep.assert(
    (await tryQuery(url("partnersync_auth"), "create table ps_auth.zz_probe (id int)")) === "42501",
    "negative test: partnersync_auth CREATE TABLE in ps_auth is denied (42501)",
  );
  rep.assert(
    (await tryQuery(url("partnersync_auth"), "create schema zz_probe")) === "42501",
    "negative test: partnersync_auth CREATE SCHEMA is denied (42501)",
  );
  const tablesBefore = JSON.stringify(
    await q(
      "select oid::int as o, relname from pg_class where relnamespace = 'ps_auth'::regnamespace order by relname",
    ),
  );

  // ------------------------------------------------------------ start the main instance through PgBouncer
  const main = await bootInstance({
    name: "auth",
    sink,
    stats,
    secret,
    authOptions: { resetDelayMs: 150 },
  });
  instances.push(main);
  const track = (res) => {
    if (res.json?.token) sink.register("session-token", res.json.token);
    const bearer = res.headers.get("set-auth-token");
    if (bearer) sink.register("bearer-token", bearer);
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const value = c.split(";")[0].split("=").slice(1).join("=");
      sink.register("cookie-token", value);
    }
    return { session: res.json?.token, bearer };
  };
  const signUp = async (inst, email, password, headers) =>
    http(inst.base, "POST", "/api/auth/sign-up/email", {
      body: { email, password, name: "Spike User" },
      headers,
    });
  const signIn = (inst, email, password) =>
    http(inst.base, "POST", "/api/auth/sign-in/email", { body: { email, password } });
  const me = (inst, bearer) =>
    http(inst.base, "GET", "/me", { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

  // ------------------------------------------------------------ item 2: email and password
  rep.begin(2, "email and password sign-up and sign-in with no email provider");
  const ctxAuth = await main.auth.$context;
  rep.assert(
    !ctxAuth.options.emailVerification?.sendVerificationEmail &&
      !ctxAuth.options.emailAndPassword.requireEmailVerification,
    "no email provider configured (no sendVerificationEmail, no verification required)",
  );
  const e1 = "user1@example.test";
  const p1 = "spike-password-one-1";
  const su = await signUp(main, e1, p1);
  const suTok = track(su);
  rep.assert(
    su.status === 200 && su.json?.user?.email === e1 && suTok.bearer,
    `sign-up over HTTP: status ${su.status}, user returned, set-auth-token header present`,
  );
  const dup = await signUp(main, e1, p1);
  rep.assert(
    dup.status >= 400 && dup.status < 500,
    `duplicate sign-up refused (status ${dup.status})`,
  );
  const bad = await signIn(main, e1, "wrong-password-xx-1");
  rep.assert(bad.status === 401, `sign-in with a wrong password refused (status ${bad.status})`);
  const si = await signIn(main, e1, p1);
  const siTok = track(si);
  rep.assert(
    si.status === 200 && si.json?.user?.id === su.json?.user?.id && siTok.bearer,
    `sign-in over HTTP: status ${si.status}, same user, set-auth-token header present`,
  );
  const upper = await signIn(main, "User1@Example.TEST", p1);
  track(upper);
  R.emailCase = `sign-in with a differently cased email: status ${upper.status}; stored email: ${(await q('select email from ps_auth."user" limit 1'))[0].email}`;
  rep.info(R.emailCase);

  // ------------------------------------------------------------ item 3: bearer token
  rep.begin(
    3,
    "bearer token from set-auth-token authenticates an Express 5 route and dies on revocation",
  );
  const noAuth = await me(main);
  rep.assert(noAuth.status === 401, "route without a token: 401");
  const junk = await me(
    main,
    `${randomBytes(16).toString("hex")}.${randomBytes(16).toString("hex")}`,
  );
  rep.assert(junk.status === 401, "route with a made-up signed-looking token: 401");
  const ok = await me(main, siTok.bearer);
  rep.assert(
    ok.status === 200 && ok.json?.userId === su.json.user.id,
    `route with the sign-in bearer token: ${ok.status}, correct user id (auth.api.getSession)`,
  );
  const so = await http(main.base, "POST", "/api/auth/sign-out", {
    body: {},
    headers: { authorization: `Bearer ${siTok.bearer}` },
  });
  rep.assert(
    so.status === 200,
    `revoke via POST /api/auth/sign-out with the bearer token: ${so.status}`,
  );
  const after = await me(main, siTok.bearer);
  rep.assert(after.status === 401, `the very next request with the revoked token: ${after.status}`);
  const other = await me(main, suTok.bearer);
  rep.assert(
    other.status === 200,
    "the other session of the same user is still valid (only the revoked one died)",
  );

  // ------------------------------------------------------------ item 4: password reset by callback
  rep.begin(
    4,
    "requestPasswordReset -> our sendResetPassword -> token captured -> resetPassword finishes",
  );
  const e2 = "user2@example.test";
  const p2old = "spike-password-two-old";
  const p2new = "spike-password-two-new";
  const su2 = await signUp(main, e2, p2old);
  const su2Tok = track(su2);
  const before = main.captured.length;
  const t0 = Date.now();
  await main.auth.api.requestPasswordReset({ body: { email: e2 } });
  const waited = Date.now() - t0;
  const gotImmediately = main.captured.length === before + 1;
  rep.assert(gotImmediately, "our sendResetPassword callback ran and handed us a token");
  const resetToken = main.captured.at(-1);
  rep.assert(
    typeof resetToken === "string" && resetToken.length > 0,
    `token captured (${sink.describe(resetToken)})`,
  );
  // Finding a/e evidence: read the stored row BEFORE it is consumed.
  const verRows = await q('select identifier, "value" from ps_auth.verification');
  R.resetStoredPlain = verRows.some((r) => r.identifier === `reset-password:${resetToken}`);
  R.resetValueIsUserId = verRows.some((r) => r.value === su2.json.user.id);
  R.awaited = { gotImmediately, waited };
  const out1 = await main.auth.api.resetPassword({
    body: { newPassword: p2new, token: resetToken },
  });
  rep.assert(out1?.status === true, "auth.api.resetPassword returned status true");
  rep.assert((await signIn(main, e2, p2old)).status === 401, "old password no longer works (401)");
  const newSi = await signIn(main, e2, p2new);
  track(newSi);
  rep.assert(newSi.status === 200, "new password works (200)");
  let reused = "accepted";
  try {
    await main.auth.api.resetPassword({
      body: { newPassword: "spike-password-two-x2", token: resetToken },
    });
  } catch (e) {
    reused = `refused (${e.status ?? e.statusCode ?? e.name})`;
  }
  rep.assert(reused.startsWith("refused"), `the same token a second time: ${reused}`);
  const oldSession = await me(main, su2Tok.bearer);
  R.sessionsRevokedOnReset = oldSession.status === 401;
  rep.info(
    `session open before the reset, after the reset: ${oldSession.status} (revokeSessionsOnPasswordReset is true)`,
  );

  // ------------------------------------------------------------ item 5: the tenant role is denied
  rep.begin(5, "partnersync_app gets permission denied on everything in ps_auth, via PgBouncer");
  const appUrl = url("partnersync_app", { pooled: true });
  rep.assert(!DIRECT_MODE, `partnersync_app connects through PgBouncer on port ${PGB_PORT}`);
  const appRole = (
    await oneShot(appUrl, (c) =>
      c.query(
        "select current_user as u, rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname = current_user",
      ),
    )
  ).rows[0];
  rep.assert(
    appRole.u === "partnersync_app" &&
      appRole.rolcanlogin &&
      !appRole.rolsuper &&
      !appRole.rolbypassrls,
    "connected through PgBouncer as partnersync_app: LOGIN, not superuser, no BYPASSRLS",
  );
  rep.assert(
    (await q("select has_schema_privilege('partnersync_app', 'ps_auth', 'USAGE') as u"))[0].u ===
      false,
    "no USAGE on schema ps_auth (catalog check)",
  );
  const live = await q("select tablename from pg_tables where schemaname = 'ps_auth' order by 1");
  for (const { tablename } of live) {
    const t = `ps_auth."${tablename}"`;
    const denied = {};
    for (const stmt of [
      `select * from ${t} limit 1`,
      `select count(*) from ${t}`,
      `delete from ${t}`,
      `update ${t} set "id" = "id"`,
      `truncate ${t}`,
    ]) {
      denied[stmt.split(" ")[0]] = await tryQuery(appUrl, stmt);
    }
    denied.insert = await tryQuery(appUrl, `insert into ${t} default values`);
    rep.assert(
      Object.values(denied).every((c) => c === "42501"),
      `${tablename}: select/count/delete/update/truncate/insert all 42501 (${JSON.stringify(denied)})`,
    );
    rep.assert(
      (
        await q(
          "select has_table_privilege('partnersync_app', $1, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as p",
          [t],
        )
      )[0].p === false,
      `${tablename}: no table privilege of any kind (catalog check)`,
    );
  }
  rep.assert(
    (await tryQuery(appUrl, "set role partnersync_auth")) === "42501",
    "partnersync_app cannot SET ROLE partnersync_auth (42501)",
  );
  rep.assert(
    (await tryQuery(appUrl, "set role spike_migrator")) === "42501",
    "partnersync_app cannot SET ROLE spike_migrator (42501)",
  );
  const schemaMsg = await oneShot(appUrl, (c) =>
    c.query('select 1 from ps_auth."user"').then(
      () => "no error",
      (e) => e.message,
    ),
  );
  rep.assert(/permission denied for schema ps_auth/.test(schemaMsg), `error text: "${schemaMsg}"`);

  // ------------------------------------------------------------ findings that need their own instances
  // (a) hashing, requireSignature
  const hashed = await bootInstance({
    name: "auth-hashed",
    sink,
    stats,
    secret,
    authOptions: { storeIdentifier: "hashed", requireSignature: true },
  });
  instances.push(hashed);
  // (f): same config but with `transaction` left at the default (off) for this config form.
  const notx = await bootInstance({
    name: "auth-notx",
    sink,
    stats,
    secret,
    authOptions: { transaction: false },
  });
  instances.push(notx);
  track(await signUp(notx, "user7@example.test", "spike-password-seven-1"));
  // (c) + (d): locked-down instance: public reset routes disabled, sign-up gated by an invitation token.
  const validInvites = new Set();
  const locked = await bootInstance({
    name: "auth-locked",
    sink,
    stats,
    secret,
    authOptions: {
      disabledPaths: ["/request-password-reset", "/reset-password"],
      invitationGate: async (t) => validInvites.has(t),
    },
  });
  instances.push(locked);

  // ---- finding a: plain text? hashing option?
  const sessionRows = await q("select token from ps_auth.session");
  for (const r of sessionRows) sink.register("db-session-token", r.token);
  R.sessionPlain = sessionRows.some((r) => r.token === suTok.session);
  const rawAsBearer = await me(main, suTok.session); // unsigned DB value, default config
  R.rawAcceptedDefault = rawAsBearer.status === 200;
  const e3 = "user3@example.test";
  const su3 = await signUp(hashed, e3, "spike-password-three-1");
  const t3 = track(su3);
  const rawOnHashed = await me(hashed, t3.session);
  const signedOnHashed = await me(hashed, t3.bearer);
  R.rawRejectedWithRequireSignature = rawOnHashed.status === 401 && signedOnHashed.status === 200;
  await hashed.auth.api.requestPasswordReset({ body: { email: e3 } });
  const tok3 = hashed.captured.at(-1);
  const ver3 = await q("select identifier from ps_auth.verification");
  R.hashedNotPlain = !ver3.some((r) => r.identifier.includes(tok3));
  R.hashedIsSha = ver3.some((r) => r.identifier === sha256b64u(`reset-password:${tok3}`));
  const res3 = await hashed.auth.api.resetPassword({
    body: { newPassword: "spike-password-three-2", token: tok3 },
  });
  R.hashedResetWorks = res3?.status === true;
  rep.finding(
    "a",
    `session.token stored in plain text: ${R.sessionPlain}. Bearer token = token + "." + HMAC signature (set-auth-token length differs from DB value). ` +
      `Raw DB value accepted as bearer with default config: ${R.rawAcceptedDefault}; rejected with bearer({requireSignature:true}) while the signed token works: ${R.rawRejectedWithRequireSignature}. ` +
      `Reset token (verification.identifier "reset-password:<token>") stored plain by default: ${R.resetStoredPlain}. ` +
      `With verification.storeIdentifier "hashed": token not in DB: ${R.hashedNotPlain}, stored as base64url(sha256("reset-password:"+token)): ${R.hashedIsSha}, reset still works: ${R.hashedResetWorks}. ` +
      `No option found to hash session.token itself.`,
  );

  // ---- finding b: cookie cache and immediate revocation
  const ctxOpts = (await main.auth.$context).options;
  const cookieNames = (su.headers.getSetCookie?.() ?? []).map((c) => c.split("=")[0]);
  const si3 = await signIn(main, e1, p1);
  const t4 = track(si3);
  const live1 = await me(main, t4.bearer);
  await q("delete from ps_auth.session where token = $1", [t4.session]); // revoke "from outside" with no Better Auth involved
  const live2 = await me(main, t4.bearer);
  R.cookieCache = JSON.stringify(ctxOpts.session?.cookieCache ?? null);
  rep.finding(
    "b",
    `session.cookieCache in effect: ${R.cookieCache} (off); cookies set on sign-in: ${cookieNames.join(", ")}. ` +
      `Revoked bearer token on the very next request: ${after.status} (sign-out); a session row deleted directly in SQL: before ${live1.status}, immediately after ${live2.status}.`,
  );

  // ---- finding c: disabled public reset route
  const mainBefore = main.captured.length;
  const openRoute = await http(main.base, "POST", "/api/auth/request-password-reset", {
    body: { email: e2 },
  });
  const closedRoute = await http(locked.base, "POST", "/api/auth/request-password-reset", {
    body: { email: e2 },
  });
  const closedReset = await http(locked.base, "POST", "/api/auth/reset-password", {
    body: { newPassword: "x".repeat(14), token: "nope" },
  });
  const callbackGet = await http(locked.base, "GET", "/api/auth/reset-password/abc?callbackURL=/x");
  // The locked instance needs a user. Sign-up is gated, so use a valid invitation (finding d, success path).
  const invite = randomBytes(16).toString("hex");
  sink.register("invitation-token", invite);
  validInvites.add(invite);
  const e4 = "user4@example.test";
  const gatedOk = await signUp(locked, e4, "spike-password-four-1", {
    "x-invitation-token": invite,
  });
  track(gatedOk);
  const serverSide = await locked.auth.api.requestPasswordReset({ body: { email: e4 } }).then(
    () => "worked",
    (e) => `error ${e.status ?? e.name}`,
  );
  const lockedToken = locked.captured.at(-1);
  const serverReset = await locked.auth.api
    .resetPassword({ body: { newPassword: "spike-password-four-2", token: lockedToken } })
    .then(
      (r) => (r?.status ? "worked" : "no"),
      (e) => `error ${e.status ?? e.name}`,
    );
  rep.finding(
    "c",
    `default config: public POST /api/auth/request-password-reset answered ${openRoute.status} and ${main.captured.length > mainBefore ? "ran" : "did not run"} our callback (a usable token is created for anyone who knows an email). ` +
      `With disabledPaths ["/request-password-reset","/reset-password"]: HTTP request-password-reset ${closedRoute.status}, HTTP reset-password ${closedReset.status}, ` +
      `server-side auth.api.requestPasswordReset ${serverSide}, auth.api.resetPassword ${serverReset}. ` +
      `disabledPaths is an exact match on the path in the HTTP router only (api/index.mjs onRequest); the GET /reset-password/:token redirect route cannot be listed with its token (it answered ${callbackGet.status}).`,
  );

  // ---- finding d: sign-up gated by an invitation
  const e5 = "user5@example.test";
  const noHeader = await signUp(locked, e5, "spike-password-five-1");
  const wrong = await signUp(locked, e5, "spike-password-five-1", {
    "x-invitation-token": randomBytes(16).toString("hex"),
  });
  const rows5 = await q('select count(*)::int as n from ps_auth."user" where email = $1', [e5]);
  const invite2 = randomBytes(16).toString("hex");
  sink.register("invitation-token", invite2);
  validInvites.add(invite2);
  const right = await signUp(locked, e5, "spike-password-five-1", {
    "x-invitation-token": invite2,
  });
  track(right);
  const serverNoHeaders = await locked.auth.api
    .signUpEmail({
      body: { email: "user6@example.test", password: "spike-password-six-1", name: "Spike User" },
    })
    .then(
      () => "created",
      (e) => `refused (${e.status ?? e.name}: ${e.body?.code ?? e.message})`,
    );
  rep.finding(
    "d",
    `mechanism: databaseHooks.user.create.before reads the "x-invitation-token" header from context.request.headers (HTTP) or context.headers (auth.api call) and returns false when it is not valid. ` +
      `No header: ${noHeader.status} ${noHeader.json?.code ?? ""}; wrong token: ${wrong.status}; rows created by the two refusals: ${rows5[0].n}; valid token: ${right.status} (gated sign-up ok: ${gatedOk.status}). ` +
      `Server-side auth.api.signUpEmail without headers: ${serverNoHeaders}. Note: the hook runs for every way a user gets created, but it only validates; consuming the invitation must be done in our own code.`,
  );
  R.gate = {
    noHeader: noHeader.status,
    wrong: wrong.status,
    right: right.status,
    gatedOk: gatedOk.status,
    rows: rows5[0].n,
    serverNoHeaders,
  };

  // ---- finding e: is sendResetPassword awaited? can the token be returned in the same request?
  const concurrentUsers = [];
  for (let i = 0; i < 4; i++) {
    const email = `user${10 + i}@example.test`;
    const s = await signUp(main, email, `spike-password-old-${i}-xx`);
    track(s);
    concurrentUsers.push({
      email,
      oldPw: `spike-password-old-${i}-xx`,
      newPw: `spike-password-new-${i}-xx`,
    });
  }
  const links = await Promise.all(
    concurrentUsers.map((u) =>
      http(main.base, "POST", "/admin/reset-link", { body: { email: u.email } }),
    ),
  );
  for (const l of links) if (l.json?.token) sink.register("reset-token", l.json.token);
  const distinct = new Set(links.map((l) => l.json?.token)).size;
  let matched = 0;
  for (let i = 0; i < links.length; i++) {
    const t = links[i].json?.token;
    if (!t) continue;
    await main.auth.api
      .resetPassword({ body: { newPassword: concurrentUsers[i].newPw, token: t } })
      .catch(() => {});
    if ((await signIn(main, concurrentUsers[i].email, concurrentUsers[i].newPw)).status === 200)
      matched += 1;
  }
  const bgDoc = (await main.auth.$context).options.advanced?.backgroundTasks?.handler
    ? "set"
    : "not set (default)";
  rep.finding(
    "e",
    `awaited, not background: after await auth.api.requestPasswordReset (callback sleeps ${150} ms) the token was already captured: ${R.awaited.gotImmediately}, call took ${R.awaited.waited} ms. ` +
      `Source: api/routes/password.mjs calls ctx.context.runInBackgroundOrAwait(sendResetPassword(...)), which awaits unless advanced.backgroundTasks.handler is set (here: ${bgDoc}). ` +
      `Our own endpoint POST /admin/reset-link returned the token in its response using AsyncLocalStorage: ${links.length} concurrent requests -> ${distinct} distinct tokens, each reset the right user: ${matched}/${links.length}.`,
  );
  R.eOk = R.awaited.gotImmediately && distinct === links.length && matched === links.length;

  // ---- finding f: queries Better Auth runs (collected below, after item 6 traffic)

  // ------------------------------------------------------------ item 6: PgBouncer, no named statements, no tokens in logs
  rep.begin(
    6,
    "everything through PgBouncer (transaction mode, no prepared statements) and no token in logs",
  );
  rep.assert(
    !DIRECT_MODE,
    "run through PgBouncer (SPIKE_DIRECT is a development switch and never passes)",
  );
  // proof that traffic really goes through a multiplexing pooler: many clients, few backends
  const pids = new Set();
  const clients = 12;
  await Promise.all(
    Array.from({ length: clients }, async () => {
      const c = new pg.Client({ connectionString: appUrl });
      await c.connect();
      for (let i = 0; i < 5; i++)
        pids.add((await c.query("select pg_backend_pid() as p")).rows[0].p);
      await c.end();
    }),
  );
  rep.assert(
    pids.size <= 5 && pids.size < clients,
    `${clients} client connections used ${pids.size} backend connections (pool_size 5): PgBouncer is multiplexing`,
  );
  const wrongDb = await oneShot(
    url("partnersync_app", { pooled: true, db: "partnersync" }),
    () => "connected",
  ).catch((e) => e.message);
  rep.assert(wrongDb !== "connected", `port ${PGB_PORT} serves only spike_auth ("${wrongDb}")`);
  const authQueries = stats.queries.filter((x) => x.tag.startsWith("auth"));
  const named = stats.queries.filter((x) => x.named);
  rep.assert(
    authQueries.length > 50,
    `Better Auth pools ran ${authQueries.length} statements through PgBouncer as partnersync_auth`,
  );
  rep.assert(
    named.length === 0,
    `named prepared statements issued by Better Auth: ${named.length}`,
  );
  const whoami = await main.pool.query(
    "select current_user as u, current_setting('server_version') as v",
  );
  rep.assert(
    whoami.rows[0].u === "partnersync_auth",
    "the Better Auth pool is connected as partnersync_auth (through port 6432)",
  );
  const ddl = stats.queries.filter((x) => /^\s*(create|alter|drop|truncate|grant)\b/i.test(x.text));
  rep.assert(
    ddl.length === 0,
    `no DDL issued at runtime by Better Auth (its own migrate step was not used): ${ddl.length}`,
  );
  const tablesAfter = JSON.stringify(
    await q(
      "select oid::int as o, relname from pg_class where relnamespace = 'ps_auth'::regnamespace order by relname",
    ),
  );
  rep.assert(
    tablesAfter === tablesBefore,
    "ps_auth objects are identical before and after all flows",
  );

  // control: a NAMED prepared statement must fail through this PgBouncer (otherwise the config is not strict)
  let control = "inconclusive";
  for (let attempt = 1; attempt <= 10 && control === "inconclusive"; attempt++) {
    const a = new pg.Client({ connectionString: appUrl });
    const b = new pg.Client({ connectionString: appUrl });
    await a.connect();
    await b.connect();
    const name = `spike_ctl_${attempt}`;
    try {
      await a.query({ name, text: "select 1 as one" });
      const pidA = (await a.query("select pg_backend_pid() as p")).rows[0].p;
      await b.query("begin");
      const pidB = (await b.query("select pg_backend_pid() as p")).rows[0].p;
      if (pidA === pidB) {
        control = await a.query({ name, text: "select 1 as one" }).then(
          () => "named statement reused without error",
          (e) => `named statement reuse failed as expected (${e.code ?? "no code"}: ${e.message})`,
        );
      }
      await b.query("rollback").catch(() => {});
    } finally {
      await a.end().catch(() => {});
      await b.end().catch(() => {});
    }
  }
  rep.info(`control, named prepared statement through this PgBouncer: ${control}`);
  R.control = control;

  // log scan at the very end, after every token of the run is known
  rep.assert(canaryWorks, "log-scan self-test: a deliberately leaked canary string is detected");
  const knownTokens = sink.knownCount();
  const leaks = sink.finalScan();
  const logLines = sink.lines.length;
  rep.assert(
    knownTokens >= 10,
    `scanner knows ${knownTokens} token strings (session, bearer, cookie, reset, invitation)`,
  );
  rep.assert(
    leaks === 0,
    `lines scanned: ${logLines} (${sink.lines.filter((l) => l.startsWith("[sql:")).length} SQL texts, ${sink.lines.filter((l) => l.startsWith("[better-auth:")).length} Better Auth log lines, the rest spike output); lines containing a token: ${leaks}`,
  );
  rep.assert(
    ["1", "2", "3", "4", "5"].every((n) => rep.items.get(Number(n)).pass),
    "items 1 to 5 all passed on these pooled connections",
  );

  // ------------------------------------------------------------ finding f: the query shapes
  const shapes = new Map();
  for (const x of authQueries) {
    const head = x.text.replace(/\s+/g, " ").trim().split(" ").slice(0, 2).join(" ").toLowerCase();
    shapes.set(head, (shapes.get(head) ?? 0) + 1);
  }
  const mainText = stats.queries.filter((x) => x.tag === "auth").map((x) => x.text);
  const allText = authQueries.map((x) => x.text).join("\n");
  const count = (list, re) => list.filter((t) => re.test(t)).length;
  const notxText = stats.queries.filter((x) => x.tag === "auth-notx").map((x) => x.text);
  const flags = {
    set: /^\s*set\b/im.test(allText) || /set_config/i.test(allText),
    advisory: /advisory/i.test(allText),
    listenNotify: /^\s*(listen|notify)\b/im.test(allText),
    savepoint: /savepoint/i.test(allText),
    namedStatements: named.length,
  };
  const levels = {};
  for (const l of sink.lines) {
    const m = l.match(/^\[better-auth:[a-z-]+:(\w+)\] (.{0,70})/);
    if (m && m[1] !== "debug" && m[1] !== "info")
      levels[`${m[1]}: ${m[2]}`] = (levels[`${m[1]}: ${m[2]}`] ?? 0) + 1;
  }
  R.shapes = [...shapes.entries()].map(([k, v]) => `${k}=${v}`).join(", ");
  rep.finding(
    "f",
    `${authQueries.length} statements from ${new Set(authQueries.map((x) => x.tag)).size} auth pools. Kinds (first two words=count): ${R.shapes}. ` +
      `With transaction:true (instance auth): BEGIN ${count(mainText, /^\s*begin/i)}, COMMIT ${count(mainText, /^\s*commit/i)}, ROLLBACK ${count(mainText, /^\s*rollback/i)}. ` +
      `With the default for the dialect form (instance auth-notx, one sign-up): BEGIN ${count(notxText, /^\s*begin/i)}, COMMIT ${count(notxText, /^\s*commit/i)}. ` +
      `Other: ${JSON.stringify(flags)}. First-use schema validation (read-only catalog queries as partnersync_auth, no extra grant): current_schemas ${count(allText.split("\n"), /current_schemas/i)}, pg_namespace/pg_class lookups ${count(allText.split("\n"), /ns\.nspname/i)} across ${new Set(authQueries.map((x) => x.tag)).size} instances. ` +
      `Better Auth warn/error log lines: ${JSON.stringify(levels)}.`,
  );
  R.flags = flags;
  if (process.env.SPIKE_SHOW_SQL) {
    for (const t of new Set(authQueries.map((x) => x.text.replace(/\s+/g, " ").slice(0, 220)))) {
      if (!/^select "primary"|^insert|^update|^delete/i.test(t)) sink.out(`  sql ${t}`);
    }
  }

  // ------------------------------------------------------------ finding g: versions
  const ver = (p) =>
    JSON.parse(readFileSync(join(here, "node_modules", p, "package.json"), "utf8"));
  const ba = ver("better-auth");
  rep.finding(
    "g",
    `better-auth ${ba.version} licence ${ba.license} engines ${JSON.stringify(ba.engines ?? "none declared")}; pg ${ver("pg").version}; express ${ver("express").version}; kysely ${ver("kysely").version}; auth (CLI) ${ver("auth").version}; node ${process.version}; Postgres ${whoami.rows[0].v}.`,
  );
  await admin.end();
} catch (e) {
  const cur = [...rep.items.keys()].at(-1);
  const msg = `unexpected error: ${String(e?.message ?? e)
    .replace(/\s+/g, " ")
    .slice(0, 300)}`;
  if (cur) rep.fail(cur, msg);
  else console.error(msg);
  if (process.env.SPIKE_DEBUG) console.error(e);
} finally {
  for (const inst of instances) await inst.close().catch(() => {});
}

// ---------------------------------------------------------------- summary
console.log("\n==== RESULT ====");
let allPass = true;
for (let n = 1; n <= 6; n++) {
  const it = rep.items.get(n);
  const pass = Boolean(it?.pass) && rep.items.has(n);
  if (!pass) allPass = false;
  console.log(
    `${pass ? "PASS" : "FAIL"}  item ${n}: ${it?.title ?? "not reached"}${pass ? "" : `  [${(it?.failures ?? ["not reached"]).join("; ")}]`}`,
  );
}
console.log(allPass ? "SPIKE RESULT: PASS (items 1 to 6)" : "SPIKE RESULT: FAIL");
process.exit(allPass ? 0 : 1);
