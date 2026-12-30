// P1-13: the identity proof. Checks, on a real Postgres reached through BOTH pooler modes, that the identity layer of
// Phase 1 works as built: the migrations apply as a non-superuser, the three roles are as strong as intended and no
// stronger, Better Auth signs people in as the auth role, the app role works through `withOrg` on reused connections, and
// two organisations never see each other, through the whole invitation path of the real API.
//
//   node tools/identity-proof/run.mjs supabase --secrets-file <file outside the repo> [--cleanup | --cleanup-only]
//   node tools/identity-proof/run.mjs supabase --secrets-file <file outside the repo> --check-file
//   node tools/identity-proof/run.mjs local [--cleanup | --cleanup-only]       (the rehearsal on the local twin)
//
// The OWNER runs the `supabase` target in their own terminal (docs/identity-proof.md). Builders and agents never do.
// Everything printed goes through redact(): no URL, password, host, project reference, token, cookie or email.
// Only made-up data is created, every piece of it carries the run id (markers.mjs), and the proof refuses to run when
// the project holds anything it did not create.
//
// Exit codes: 0 all checks passed; 1 a check failed or the run broke; 2 bad command line, secrets file or services;
// 3 refused because the project holds data this proof did not create (nothing was changed).
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import {
  installRedactingConsole,
  redact,
  registerUrl,
  registerValues,
} from "../rls-proof/redact.mjs";
import { parseArgs, USAGE } from "./args.mjs";
import { dataApiChecks, inventoryChecks, preflightChecks, roleChecks } from "./catalog-checks.mjs";
import { apiFlow, ORIGIN } from "./flow.mjs";
import { InjectedFailure, makeInject } from "./inject.mjs";
import {
  cleanupRun,
  collectFacts,
  ensureLedger,
  finishRun,
  leftovers,
  readRuns,
  startRun,
} from "./ledger.mjs";
import {
  chooseSessionPort,
  DEFAULT_SUPERUSER_URL,
  localNames,
  localUrls,
  prepareLocal,
  resetLocal,
  transactionPort,
} from "./local.mjs";
import {
  REFUSAL_HELP,
  assessData,
  newRunId,
  orgName,
  unknownTables,
  userEmail,
} from "./markers.mjs";
import { createReporter, describeError } from "./report.mjs";
import { authRoleChecks, appRoleChecks } from "./role-checks.mjs";
import {
  HOSTED_ROLES,
  REQUIRED_KEYS,
  SecretsFileError,
  describeCheck,
  loadSecretsFile,
  parsePgUrl,
  validateValues,
} from "./secrets-file.mjs";

installRedactingConsole();
const report = createReporter({ write: (line) => console.log(line), redact });
const bye = (e) => {
  console.error(`FAILED: ${redact(describeError(e))}`);
  process.exit(1);
};
process.on("uncaughtException", bye);
process.on("unhandledRejection", bye);

const q = pg.escapeIdentifier;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quit = (code, ...lines) => {
  for (const l of lines) (code === 0 ? console.log : console.error)(l);
  process.exit(code);
};

const args = parseArgs(process.argv.slice(2), process.env);
if (args.help) quit(0, USAGE);
if (args.error) quit(2, args.error, USAGE);

const repoRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."));

// ---------------------------------------------------------------------------------------------------------------------
// Configuration: the hosted target reads ONLY the secrets file; the local target builds throwaway rehearsal values.
// ---------------------------------------------------------------------------------------------------------------------

function supabaseConfig() {
  let values;
  try {
    values = loadSecretsFile(args.secretsFile, { repoRoot, uid: process.getuid?.() });
  } catch (error) {
    if (error instanceof SecretsFileError) quit(2, error.message);
    throw error;
  }
  for (const key of REQUIRED_KEYS) registerUrl(values[key]);
  const result = validateValues(values);
  const { lines, ok } = describeCheck(result);
  if (args.checkFile) quit(ok ? 0 : 2, ...lines);
  if (!ok) quit(2, ...lines);
  const url = (key) => values[key];
  const pw = (key) => parsePgUrl(values[key]).password;
  return {
    roles: HOSTED_ROLES,
    adminUrl: url("SUPABASE_ADMIN_DATABASE_URL"),
    modes: [
      {
        name: "session",
        label: "session pooler",
        appUrl: url("SUPABASE_APP_DATABASE_URL_SESSION"),
        authUrl: url("SUPABASE_AUTH_DATABASE_URL_SESSION"),
      },
      {
        name: "transaction",
        label: "transaction pooler",
        appUrl: url("SUPABASE_APP_DATABASE_URL_TRANSACTION"),
        authUrl: url("SUPABASE_AUTH_DATABASE_URL_TRANSACTION"),
      },
    ],
    dataApiRoles: ["anon", "authenticated"],
    passwords: {
      app: pw("SUPABASE_APP_DATABASE_URL_SESSION"),
      auth: pw("SUPABASE_AUTH_DATABASE_URL_SESSION"),
    },
    // The shared pooler may need a moment to learn a new password (observed once in the Phase 0 proof).
    retry: { attempts: 8, delayMs: 5000 },
  };
}

async function localConfig() {
  const names = localNames(process.env.IDENTITY_PROOF_LOCAL_PREFIX ?? "idrh");
  const superUrl = process.env.LOCAL_ADMIN_DATABASE_URL ?? DEFAULT_SUPERUSER_URL;
  if (args.reset) {
    await resetLocal(names, superUrl);
    quit(0, "rehearsal reset: the throwaway database and its roles were dropped");
  }
  await prepareLocal(names, superUrl);
  const sessionPort = await chooseSessionPort(process.env);
  const urls = localUrls(names, superUrl, {
    transactionPort: transactionPort(process.env),
    sessionPort,
  });
  for (const u of [
    urls.admin,
    urls.appSession,
    urls.appTransaction,
    urls.authSession,
    urls.authTransaction,
  ]) {
    registerUrl(u);
  }
  if (urls.sessionIsDirect) {
    report.info(
      "the session pooler of the rehearsal is not running (port 6433): the direct connection stands in for it, so session mode was NOT separately exercised",
    );
  }
  return {
    roles: names.roles,
    adminUrl: urls.admin,
    modes: [
      {
        name: "session",
        label: urls.sessionIsDirect ? "session mode (direct connection)" : "session pooler",
        appUrl: urls.appSession,
        authUrl: urls.authSession,
      },
      {
        name: "transaction",
        label: "transaction pooler",
        appUrl: urls.appTransaction,
        authUrl: urls.authTransaction,
      },
    ],
    dataApiRoles: names.dataApiRoles,
    passwords: { app: names.passwords.app, auth: names.passwords.auth },
    retry: { attempts: 4, delayMs: 1000 },
  };
}

async function loadDist() {
  const url = (rel) => pathToFileURL(`${repoRoot}/${rel}`).href;
  try {
    return {
      db: await import(url("packages/db/dist/index.js")),
      compose: await import(url("apps/api/dist/compose.js")),
      config: await import(url("apps/api/dist/config.js")),
      bootstrap: await import(url("apps/api/dist/bootstrap.js")),
      logger: await import(url("apps/api/dist/logger.js")),
    };
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") {
      quit(
        2,
        "The built packages are missing. Run `pnpm install --frozen-lockfile && pnpm build` first.",
      );
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------------

async function tryLogin(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 20000 });
  client.on("error", () => undefined);
  try {
    await client.connect();
    const { rows } = await client.query("select current_user as u");
    return { ok: true, user: rows[0].u };
  } catch (error) {
    return { ok: false, code: typeof error?.code === "string" ? error.code : "error" };
  } finally {
    await client.end().catch(() => undefined);
  }
}

const NETWORK = /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_|EHOST|ENETUNREACH|error$)/;

/**
 * Logs in as a product role through one URL. Migrations create the roles WITHOUT a password, so when the login is
 * refused (and the cause is not the network) the admin sets the password from the secrets file and the login is tried
 * again a few times: a shared pooler can take a moment to learn a new password.
 */
async function ensureLogin(cfg, admin, { kind, role, url, password, modeLabel }) {
  let result = await tryLogin(url);
  if (!result.ok && !NETWORK.test(result.code)) {
    try {
      await admin.query(`alter role ${q(role)} with password ${pg.escapeLiteral(password)}`);
    } catch (error) {
      report.check(
        `the admin role can set the password of the ${kind} role`,
        false,
        describeError(error),
      );
      return false;
    }
    report.info(
      `the first login of the ${kind} role was refused (${result.code}); its password was set from the secrets file`,
    );
    for (let i = 1; i <= cfg.retry.attempts && !result.ok; i += 1) {
      await sleep(cfg.retry.delayMs);
      result = await tryLogin(url);
      if (!result.ok) report.info(`login retry ${i} of ${cfg.retry.attempts}: ${result.code}`);
    }
  }
  report.check(
    `the ${kind} role logs in through the ${modeLabel}`,
    result.ok && result.user === role,
    result.ok ? "" : result.code,
  );
  return result.ok && result.user === role;
}

const HIGH = { limit: 100_000, windowMs: 60_000 };

// ---------------------------------------------------------------------------------------------------------------------
// One pooler mode: made-up organisations and people, role checks, the identity flow
// ---------------------------------------------------------------------------------------------------------------------

async function runMode(cfg, ctx, mode) {
  const { dist, runId, secret, inject } = ctx;
  const label = mode.label;
  report.heading(`${label}`);
  const emails = Object.fromEntries(
    ["a", "b", "invitee"].map((who) => [who, userEmail(runId, mode.name, who)]),
  );
  const passwords = Object.fromEntries(
    ["a", "b", "invitee"].map((who) => [who, randomBytes(18).toString("base64url")]),
  );
  registerValues(...Object.values(emails), ...Object.values(passwords));

  const env = {
    PS_ENV: "production",
    DATABASE_URL: mode.appUrl,
    AUTH_DATABASE_URL: mode.authUrl,
    BETTER_AUTH_SECRET: secret,
    BASE_URL: "https://api.proof.example.test",
    TRUSTED_ORIGINS: ORIGIN,
    SIGNUP_MODE: "invitation",
    LOG_LEVEL: "silent",
  };

  // 1. The owner's bootstrap script (the product's own: apps/api/src/bootstrap.ts), once per organisation.
  const boot = async (who) => {
    const out = [];
    const err = [];
    const code = await dist.bootstrap.runBootstrap(
      {
        ...env,
        BOOTSTRAP_ORG_NAME: orgName(runId, mode.name, who),
        BOOTSTRAP_ADMIN_EMAIL: emails[who],
        BOOTSTRAP_ADMIN_PASSWORD: passwords[who],
        BOOTSTRAP_ADMIN_NAME: `Proof ${who.toUpperCase()}`,
        BOOTSTRAP_DATABASE_URL: cfg.adminUrl,
      },
      { out: (l) => out.push(l), err: (l) => err.push(l) },
    );
    const kv = Object.fromEntries(out.map((l) => l.split("=")));
    return {
      code,
      orgId: kv.organization_id ?? "",
      userId: kv.user_id ?? "",
      err: err.join(" | "),
    };
  };
  const a = await boot("a");
  const b = await boot("b");
  report.check(
    `the bootstrap script creates two Admins and two organisations (Better Auth as the auth role, create_organization as the admin) [${label}]`,
    a.code === 0 && b.code === 0 && Boolean(a.orgId && b.orgId && a.userId && b.userId),
    a.code === 0 && b.code === 0 ? "" : `${a.err} ${b.err}`.trim(),
  );
  if (a.code !== 0 || b.code !== 0) return;
  inject("after-bootstrap");

  // 2. Database-level checks as the app role and the auth role.
  await appRoleChecks({
    report,
    label,
    dist,
    appUrl: mode.appUrl,
    roles: cfg.roles,
    orgA: a.orgId,
    orgB: b.orgId,
    userA: a.userId,
    userB: b.userId,
    probeOrgName: orgName(runId, mode.name, "b"),
  });
  await authRoleChecks({ report, label, authUrl: mode.authUrl, roles: cfg.roles });

  // 3. The identity flow through the real application.
  const apiConfig = dist.config.loadConfig(env);
  const runtime = dist.compose.composeApp(apiConfig, {
    logger: dist.logger.silentLogger,
    appPoolSize: 2,
    authPoolSize: 2,
    limits: { signIn: HIGH, signUp: HIGH, changePassword: HIGH, session: HIGH },
    routeLimits: {
      invitationPreview: HIGH,
      invitationAccept: HIGH,
      resetLinkCreate: HIGH,
      resetLinkUse: HIGH,
    },
  });
  try {
    await apiFlow({
      report,
      label,
      app: runtime.app,
      orgA: a.orgId,
      orgB: b.orgId,
      orgAName: orgName(runId, mode.name, "a"),
      adminA: { id: a.userId, email: emails.a, password: passwords.a },
      adminB: { id: b.userId, email: emails.b, password: passwords.b },
      invitee: {
        id: "",
        email: emails.invitee,
        password: passwords.invitee,
        name: "Proof Invitee",
      },
      register: registerValues,
      inject,
    });
  } finally {
    await runtime.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------------------------------------------------

async function cleanup(cfg, ctx) {
  const { admin, dist } = ctx;
  report.heading("cleanup");
  const runs = await readRuns(admin);
  const todo = [...runs].filter(([, state]) => !state.cleaned).map(([id]) => id);
  if (todo.length === 0) {
    report.info("nothing to clean up: no earlier run left anything");
    return;
  }
  const tables = (await collectFacts(admin, cfg.roles.definer)).tables;
  if (!tables.includes("ps_app.memberships")) {
    report.info("the identity tables do not exist: nothing to clean up");
    return;
  }
  const mode = cfg.modes[0];
  const ok = await ensureLogin(cfg, admin, {
    kind: "app",
    role: cfg.roles.app,
    url: mode.appUrl,
    password: cfg.passwords.app,
    modeLabel: mode.label,
  });
  if (!ok) return;
  const db = dist.db.createDb({
    connectionString: mode.appUrl,
    max: 1,
    connectionTimeoutMillis: 20000,
  });
  try {
    for (const runId of todo) {
      const done = await cleanupRun({ admin, db, definerRole: cfg.roles.definer, runId });
      report.info(
        `run ${runId}: removed ${done.users} person(s) and ${done.memberships} membership(s); kept ${done.organisations} organisation(s), their invitations and audit rows`,
      );
      const left = await leftovers({ admin, definerRole: cfg.roles.definer, runId });
      report.check(
        `cleanup of run ${runId} leaves no made-up person and no membership`,
        left.users === 0 && left.memberships === 0,
        `${left.users} people, ${left.memberships} memberships left`,
      );
    }
  } finally {
    await db.end().catch(() => undefined);
  }
  report.info(
    "kept on purpose: organisations, invitations and audit rows (audit_log is append-only for every role, and the others are tied to it); they carry the run id, so the next run recognises them",
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------------

async function main() {
  const cfg = args.target === "supabase" ? supabaseConfig() : await localConfig();

  if (args.target === "local" && (args.plantStranger || args.removeStranger)) {
    const client = new pg.Client({ connectionString: cfg.adminUrl });
    await client.connect();
    try {
      if (args.plantStranger) {
        await client.query(
          `insert into ps_auth."user" (id, name, email, "emailVerified")
           values ('stranger-1', 'Stranger', 'stranger@example.test', false) on conflict do nothing`,
        );
        quit(0, "planted one person that this proof did not create (rehearsal of the refusal)");
      }
      const gone = await client.query("delete from ps_auth.\"user\" where id = 'stranger-1'");
      quit(0, `removed ${gone.rowCount} planted person(s)`);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  for (const mode of cfg.modes) registerValues(mode.appUrl, mode.authUrl);
  const { inject, ignored } = makeInject({ target: args.target, env: process.env });
  if (ignored)
    report.info("IDENTITY_PROOF_FAIL_AT is set but is honoured only by the local target: ignored");

  const dist = await loadDist();
  const runId = newRunId(randomBytes);
  const secret = randomBytes(48).toString("base64");
  registerValues(secret);
  report.info(
    args.cleanupOnly
      ? `identity proof cleanup, target=${args.target}`
      : `identity proof, target=${args.target}, run ${runId}`,
  );
  if (args.target === "supabase" && !args.cleanupOnly) {
    report.info("the Better Auth secret is generated now, kept in memory and never stored");
  }

  const admin = new pg.Client({ connectionString: cfg.adminUrl, connectionTimeoutMillis: 30000 });
  admin.on("error", () => undefined);
  await admin.connect();
  const ctx = { admin, dist, runId, secret, inject };
  let started = false;
  let failure;
  try {
    report.heading("preflight");
    const adminName = await preflightChecks({ admin, report, target: args.target });

    // The refusal rule: look BEFORE changing anything.
    let facts;
    try {
      facts = await collectFacts(admin, cfg.roles.definer);
    } catch (error) {
      quit(
        3,
        `REFUSED: the identity tables could not be inspected (${error?.code ?? "error"}). ${REFUSAL_HELP}`,
      );
    }
    const runs = await readRuns(admin);
    const verdict = assessData(facts, new Set(runs.keys()));
    if (!verdict.ok) {
      quit(3, `REFUSED: ${verdict.reasons.join("; ")}.`, REFUSAL_HELP);
    }
    report.check(
      "the project holds no data this proof did not create",
      true,
      `${runs.size} earlier run(s), ${facts.orgNames.length} organisation(s), ${facts.userEmails.length} person(s)`,
    );
    const open = [...runs.values()].filter((r) => !r.cleaned).length;
    if (open > 0) {
      report.info(
        `${open} earlier run(s) left made-up data that is not cleaned up (harmless; --cleanup or --cleanup-only removes it)`,
      );
    }

    if (!args.cleanupOnly) {
      await ensureLedger(admin);
      await startRun(admin, runId);
      started = true;
      inject("after-ledger");

      report.heading("migrations");
      const first = await dist.db.runMigrations({
        connectionString: cfg.adminUrl,
        roles: cfg.roles,
      });
      report.check(
        "the committed migrations apply as the non-superuser admin",
        true,
        `applied ${first.applied.length}, skipped ${first.skipped.length}`,
      );
      const second = await dist.db.runMigrations({
        connectionString: cfg.adminUrl,
        roles: cfg.roles,
      });
      const files = await dist.db.loadMigrations(dist.db.defaultMigrationsDir(), cfg.roles);
      const recorded = (
        await admin.query("select name from ps_meta.migrations order by name")
      ).rows.map((r) => r.name);
      report.check(
        "a second run applies nothing and every migration is recorded with its checksum",
        second.applied.length === 0 && recorded.join() === files.map((f) => f.name).join(),
        `applied ${second.applied.length}, ${recorded.length} of ${files.length} recorded`,
      );
      inject("after-migrations");

      const after = await collectFacts(admin, cfg.roles.definer);
      const strange = unknownTables(after.tables);
      report.check(
        "every table in the identity schemas is one this proof knows",
        strange.length === 0,
        strange.length ? strange.join(", ") : `${after.tables.length} tables`,
      );

      report.heading("roles, ownership and grants (as the admin)");
      await roleChecks({ admin, report, roles: cfg.roles, adminName });
      await inventoryChecks({ admin, report, roles: cfg.roles, dist });
      await dataApiChecks({ admin, report, dataApiRoles: cfg.dataApiRoles });

      report.heading("logins of the product roles");
      for (const mode of cfg.modes) {
        await ensureLogin(cfg, admin, {
          kind: "app",
          role: cfg.roles.app,
          url: mode.appUrl,
          password: cfg.passwords.app,
          modeLabel: mode.label,
        });
        await ensureLogin(cfg, admin, {
          kind: "auth",
          role: cfg.roles.auth,
          url: mode.authUrl,
          password: cfg.passwords.auth,
          modeLabel: mode.label,
        });
      }
      for (const mode of cfg.modes) await runMode(cfg, ctx, mode);
    }
  } catch (error) {
    failure = error;
    if (error instanceof InjectedFailure) {
      console.error(`FAILED: ${error.message}`);
    } else {
      console.error(`FAILED: ${redact(describeError(error))}`);
    }
  }

  if (args.cleanup || args.cleanupOnly) {
    try {
      await cleanup(cfg, ctx);
    } catch (error) {
      failure ??= error;
      console.error(`FAILED during cleanup: ${redact(describeError(error))}`);
    }
  } else if (started) {
    report.info(
      `made-up data of run ${runId} remains (marked with that run id). Remove it with --cleanup-only; see docs/identity-proof.md`,
    );
  }
  if (started && failure === undefined) await finishRun(admin, runId).catch(() => undefined);
  await admin.end().catch(() => undefined);

  const { failed } = report.summary(args.target, { stopped: failure !== undefined });
  process.exit(failure !== undefined || failed > 0 ? 1 : 0);
}

await main();
