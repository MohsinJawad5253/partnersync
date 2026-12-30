// Wires the real parts together: the two database pools, Better Auth, the session resolver and the Express app.
// server.ts uses it, and so do the database tests, so what the tests exercise is what runs.
import { createAuthDatabase, createDb, type AuthDatabase, type Db } from "@partnersync/db";
import type { Express } from "express";
import { createApp, type CreateAppOptions } from "./app.js";
import { createAuth, type PartnerSyncAuth } from "./auth/create-auth.js";
import { createInvitationCheck } from "./auth/invitation-gate.js";
import { mountAuth, type MountAuthOptions } from "./auth/mount.js";
import { createSessionResolver } from "./auth/session-resolver.js";
import type { Config } from "./config.js";
import { createLogger, type Logger } from "./logger.js";

export interface ComposeOptions {
  logger?: Logger;
  /** Pool sizes. Default 5 each. Keep the auth pool at or below the pooler's pool size. */
  appPoolSize?: number;
  authPoolSize?: number;
  limits?: MountAuthOptions["limits"];
  /** Limits of the declared routes that name one (invitation preview and accept). */
  routeLimits?: CreateAppOptions["routeLimits"];
  /** Milliseconds since the epoch, for every rate-limit window (sign-in and the declared routes). */
  now?: () => number;
  /** The application clock (invitation expiry and status). Default: the system clock. */
  clock?: () => Date;
  /** Routes added to the built-in ones (tests). */
  extraRoutes?: CreateAppOptions["extraRoutes"];
}

export interface Runtime {
  app: Express;
  auth: PartnerSyncAuth;
  /** The app role: tenant work and `ps_identity` function calls. */
  db: Db;
  authDb: AuthDatabase;
  logger: Logger;
  /** Closes both pools. */
  close(): Promise<void>;
}

export function composeApp(config: Config, options: ComposeOptions = {}): Runtime {
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const db = createDb({
    connectionString: config.databaseUrl,
    ...(options.appPoolSize !== undefined ? { max: options.appPoolSize } : {}),
    onPoolError: (error) => logger.error("db_pool_error", { error }),
  });
  const authDb = createAuthDatabase({
    connectionString: config.authDatabaseUrl,
    ...(options.authPoolSize !== undefined ? { max: options.authPoolSize } : {}),
    onPoolError: (error) => logger.error("auth_db_pool_error", { error }),
  });
  const auth = createAuth({
    config,
    dialect: authDb.dialect,
    invitationCheck: createInvitationCheck(db),
    logger,
  });
  const app = createApp({
    config,
    db,
    logger,
    sessionResolver: createSessionResolver(auth),
    auth,
    ...(options.clock !== undefined ? { now: options.clock } : {}),
    ...(options.routeLimits !== undefined ? { routeLimits: options.routeLimits } : {}),
    ...(options.now !== undefined ? { rateLimitNow: options.now } : {}),
    ...(options.extraRoutes !== undefined ? { extraRoutes: options.extraRoutes } : {}),
    mountBeforeBody: (expressApp) =>
      mountAuth(expressApp, {
        auth,
        config,
        logger,
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      }),
  });
  return {
    app,
    auth,
    db,
    authDb,
    logger,
    close: async () => {
      await Promise.all([db.end(), authDb.end()]);
    },
  };
}
