// Builds a Better Auth instance for the spike. Variants (hashing, disabled paths, invitation gate) are
// switched on with options so each "also check" question can be tested against the real library.
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import { PostgresDialect } from "kysely";
import { AUTH_SCHEMA } from "./config.mjs";

export function makeAuth({
  pool,
  baseURL,
  secret,
  log = () => {},
  onResetToken = () => {},
  storeIdentifier,
  disabledPaths,
  invitationGate,
  requireSignature = false,
  validateSchema,
  resetDelayMs = 0,
  transaction = true,
}) {
  return betterAuth({
    // The docs form for a non-default schema: a Kysely dialect around our own pg Pool plus schemaName.
    // https://www.better-auth.com/docs/adapters/postgresql#use-a-non-default-schema
    // `transaction` must be set by hand in this form: it defaults to off (kysely-adapter createKyselyAdapter).
    database: {
      dialect: new PostgresDialect({ pool }),
      type: "postgres",
      schemaName: AUTH_SCHEMA,
      transaction,
    },
    baseURL,
    secret,
    telemetry: { enabled: false },
    // Our own sink: nothing goes to the console, so the spike can scan every line.
    logger: {
      level: "debug",
      log: (level, message, ...args) => log("better-auth", level, message, args),
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 12,
      revokeSessionsOnPasswordReset: true,
      // No email provider: the callback only hands the token back to our code.
      sendResetPassword: async ({ token }) => {
        if (resetDelayMs) await new Promise((resolve) => setTimeout(resolve, resetDelayMs));
        onResetToken(token);
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    plugins: [bearer({ requireSignature })],
    ...(storeIdentifier ? { verification: { storeIdentifier } } : {}),
    ...(disabledPaths ? { disabledPaths } : {}),
    ...(validateSchema === undefined ? {} : { advanced: { database: { validateSchema } } }),
    ...(invitationGate
      ? {
          databaseHooks: {
            user: {
              create: {
                // context.headers is set for HTTP requests and for auth.api calls that pass headers.
                before: async (_user, context) => {
                  const token =
                    context?.request?.headers?.get("x-invitation-token") ??
                    context?.headers?.get?.("x-invitation-token");
                  if (!token || !(await invitationGate(token))) return false;
                },
              },
            },
          },
        }
      : {}),
  });
}
