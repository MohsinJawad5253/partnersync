// Bootstrap (P1-06, ADR 0004 condition 5, task answers of 2026-12-30): creates the first Admin and the first
// organisation. The OWNER runs it in their own terminal; it is never part of the running API.
//
//   BOOTSTRAP_ORG_NAME, BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_PASSWORD   (and optionally BOOTSTRAP_ADMIN_NAME)
//   BOOTSTRAP_DATABASE_URL    a database URL that may execute ps_identity.create_organization: the migration role
//                             (hosted: only the owner types it; no agent ever gets it). Locally the app role works
//                             after `node tools/db-dev/local-grants.mjs`.
//   plus the API's own variables (PS_ENV, DATABASE_URL, AUTH_DATABASE_URL, BETTER_AUTH_SECRET, BASE_URL, ...) so that
//   Better Auth is configured exactly as in the running API.
//
// Everything comes from environment variables, never from argv (a command line shows up in process lists and shell
// history), and nothing sensitive is ever printed: the output is the organisation id and the user id, nothing else.
// Error output names a stage and, for a database error, its SQLSTATE; never a message, a value, an email or a password.
//
// The user is created through Better Auth's server-side API inside `runInBootstrapScope`, the one explicit path past the
// sign-up gate (auth/bootstrap-scope.ts). If a user with that email already exists their password is NOT touched and
// the password given here is not even compared. Each run creates one new organisation. The session that sign-up opens
// is deleted again: bootstrap leaves no session behind.
import { pathToFileURL } from "node:url";
import { createAuthDatabase, createDb } from "@partnersync/db";
import { z } from "zod";
import { runInBootstrapScope } from "./auth/bootstrap-scope.js";
import { createAuth, MIN_PASSWORD_LENGTH } from "./auth/create-auth.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";

export interface BootstrapIo {
  out(line: string): void;
  err(line: string): void;
}

const input = z.object({
  BOOTSTRAP_ORG_NAME: z
    .string({ error: "BOOTSTRAP_ORG_NAME is required" })
    .refine((v) => v.trim().length >= 1 && v.trim().length <= 200, {
      error: "BOOTSTRAP_ORG_NAME must be 1 to 200 characters",
    }),
  BOOTSTRAP_ADMIN_EMAIL: z.email({ error: "BOOTSTRAP_ADMIN_EMAIL must be an email address" }),
  BOOTSTRAP_ADMIN_PASSWORD: z
    .string({ error: "BOOTSTRAP_ADMIN_PASSWORD is required" })
    .min(MIN_PASSWORD_LENGTH, {
      error: `BOOTSTRAP_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
    })
    .max(128, { error: "BOOTSTRAP_ADMIN_PASSWORD must be at most 128 characters" }),
  BOOTSTRAP_ADMIN_NAME: z.string().trim().min(1).max(200).default("Administrator"),
  BOOTSTRAP_DATABASE_URL: z.string({ error: "BOOTSTRAP_DATABASE_URL is required" }).refine(
    (value) => {
      try {
        const url = new URL(value);
        return url.protocol === "postgres:" || url.protocol === "postgresql:";
      } catch {
        return false;
      }
    },
    { error: "BOOTSTRAP_DATABASE_URL must be a postgres:// or postgresql:// URL" },
  ),
});

/** Unset and empty are the same thing, as in config.ts. */
function dropEmpty(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value.trim() !== "") out[key] = value;
  }
  return out;
}

function sqlState(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return ` (SQLSTATE ${code})`;
  }
  return "";
}

export interface BootstrapOptions {
  /** Process arguments after the script name. Any argument is refused. */
  args?: readonly string[];
}

/** Returns the process exit code: 0 on success, 1 on any failure. */
export async function runBootstrap(
  env: Readonly<Record<string, string | undefined>>,
  io: BootstrapIo,
  options: BootstrapOptions = {},
): Promise<number> {
  if ((options.args ?? []).length > 0) {
    io.err(
      "bootstrap takes no arguments: pass everything in environment variables (see apps/api/README.md)",
    );
    return 1;
  }

  const clean = dropEmpty(env);
  const parsed = input.safeParse(clean);
  if (!parsed.success) {
    // The messages above are fixed strings: no input value is in them.
    io.err(
      `bootstrap failed (configuration):\n${parsed.error.issues.map((i) => `  - ${i.message}`).join("\n")}`,
    );
    return 1;
  }
  let config;
  try {
    config = loadConfig(env);
  } catch (error) {
    io.err(error instanceof ConfigError ? error.message : "bootstrap failed (configuration)");
    return 1;
  }
  const values = parsed.data;
  const email = values.BOOTSTRAP_ADMIN_EMAIL.toLowerCase();

  // Errors only, to stderr, scrubbed by the logger. Nothing reaches stdout except the two ids.
  const logger = createLogger({ level: "error", sink: (line) => io.err(line) });
  const authDb = createAuthDatabase({ connectionString: config.authDatabaseUrl, max: 2 });
  const bootstrapDb = createDb({ connectionString: values.BOOTSTRAP_DATABASE_URL, max: 1 });
  let stage: "user" | "organization" = "user";
  try {
    const auth = createAuth({
      config,
      dialect: authDb.dialect,
      // The gate is bypassed by the bootstrap scope, never by this check: it refuses everything.
      invitationCheck: async () => false,
      logger,
    });
    const context = await auth.$context;

    let userId: string;
    const existing = await context.internalAdapter.findUserByEmail(email);
    if (existing !== null) {
      userId = existing.user.id; // the existing password is left exactly as it is
    } else {
      const created = await runInBootstrapScope(() =>
        auth.api.signUpEmail({
          body: {
            name: values.BOOTSTRAP_ADMIN_NAME,
            email,
            password: values.BOOTSTRAP_ADMIN_PASSWORD,
          },
        }),
      );
      userId = created.user.id;
      // Sign-up opens a session (autoSignIn). Bootstrap needs none: delete it.
      if (created.token !== null) await context.internalAdapter.deleteSession(created.token);
    }

    stage = "organization";
    const { rows } = await bootstrapDb.query<{ id: string }>(
      "select ps_identity.create_organization($1, $2) as id",
      [userId, values.BOOTSTRAP_ORG_NAME],
    );
    const organizationId = rows[0]?.id;
    if (organizationId === undefined) throw new Error("create_organization returned no row");
    io.out(`organization_id=${organizationId}`);
    io.out(`user_id=${userId}`);
    return 0;
  } catch (error) {
    io.err(`bootstrap failed (${stage})${sqlState(error)}`);
    return 1;
  } finally {
    await Promise.allSettled([authDb.end(), bootstrapDb.end()]);
  }
}

// Run only when started as a script (`pnpm --filter @partnersync/api bootstrap`), never when imported by a test.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await runBootstrap(
    process.env,
    { out: (line) => console.log(line), err: (line) => console.error(line) },
    { args: process.argv.slice(2) },
  );
}
