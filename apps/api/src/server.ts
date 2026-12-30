// Starts the API from the environment. Run with `node dist/server.js` after the variables in apps/api/README.md are
// set. A bad configuration prints the problem (never a value) and exits with status 1, before a pool or a listener exists.
import { pathToFileURL } from "node:url";
import { ConfigError } from "./config.js";
import { startApi, type RunningApi } from "./start.js";

export interface ServerIo {
  err(line: string): void;
}

/** Returns the running API, or null after printing why it could not start (the caller exits with status 1). */
export async function runServer(
  env: Readonly<Record<string, string | undefined>>,
  io: ServerIo,
): Promise<RunningApi | null> {
  try {
    return await startApi(env);
  } catch (error) {
    // ConfigError messages hold variable names and rules only. Anything else is reported by name, never by message:
    // a connection error can carry a host name or a user name.
    io.err(
      error instanceof ConfigError
        ? error.message
        : `The API could not start (${error instanceof Error ? error.name : "unknown error"})`,
    );
    return null;
  }
}

// Run only when started as a script, never when imported by a test.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const running = await runServer(process.env, { err: (line) => console.error(line) });
  if (running === null) {
    process.exitCode = 1;
  } else {
    const shutdown = () => void running.stop();
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }
}
