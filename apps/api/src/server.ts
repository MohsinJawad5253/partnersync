// Starts the API from the environment. Run with `node dist/server.js` after the variables in apps/api/README.md are
// set. A bad configuration prints the problem (never a value) and exits with status 1.
import { createDb } from "@partnersync/db";
import { createApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";

function main(): void {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    // ConfigError messages hold variable names and rules only. Anything else is reported by name.
    console.error(
      error instanceof ConfigError ? error.message : "The configuration could not be loaded",
    );
    process.exitCode = 1;
    return;
  }

  const logger = createLogger({ level: config.logLevel });
  const db = createDb({
    connectionString: config.databaseUrl,
    onPoolError: (error) => logger.error("db_pool_error", { error }),
  });
  const app = createApp({
    config,
    db,
    logger,
    // No session resolver until P1-06 (Better Auth): every request to a session or org route is answered 401.
    sessionResolver: async () => null,
  });

  const server = app.listen(config.port, (error) => {
    if (error) {
      logger.error("listen_failed", { error });
      process.exitCode = 1;
      return;
    }
    logger.info("listening", { port: config.port, env: config.env });
  });

  const stop = () => {
    server.close(() => void db.end());
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

main();
