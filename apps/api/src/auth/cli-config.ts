// Read ONLY by the Better Auth CLI `generate` command, from the test auth/schema.db.test.ts (and by anyone who wants to
// regenerate packages/db/migrations/0002_better_auth_tables.sql by hand; see apps/api/README.md). It builds the SAME
// options as the running API through `buildAuthOptions`, so the generated SQL is the SQL of the final configuration
// (ADR 0004: the committed Better Auth SQL equals what `generate` prints). The CLI connects to the database named in
// PS_GENERATE_DATABASE_URL, read-only, only to compare; it never runs the SQL it prints.
// Nothing imports this file at runtime.
import { createAuthDatabase } from "@partnersync/db";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./create-auth.js";
import { silentLogger } from "../logger.js";

const url = process.env["PS_GENERATE_DATABASE_URL"];
if (url === undefined || url === "") {
  throw new Error("PS_GENERATE_DATABASE_URL must name an empty throwaway database (local only)");
}

export const auth = betterAuth(
  buildAuthOptions({
    config: {
      // Throwaway values: they shape no table. The secret only has to pass the length check.
      authSecret: "generate-only-throwaway-secret-0123456789abcdef",
      baseUrl: "http://localhost:4000",
      trustedOrigins: [],
      signupMode: "open",
      env: "development",
    },
    dialect: createAuthDatabase({ connectionString: url, max: 1 }).dialect,
    invitationCheck: async () => false,
    logger: silentLogger,
  }),
);
