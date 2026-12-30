// The startup path of the API: configuration, then pools, Better Auth and the listener. Split from server.ts so a test
// can run it. A bad configuration (for example PS_ENV=production with SIGNUP_MODE=open, a secret shorter than 32
// bytes, an empty TRUSTED_ORIGINS in production) throws a ConfigError BEFORE any pool or listener exists.
import type { Server } from "node:http";
import { composeApp, type ComposeOptions, type Runtime } from "./compose.js";
import { loadConfig, type Config } from "./config.js";

export interface RunningApi {
  config: Config;
  runtime: Runtime;
  server: Server;
  /** Stops accepting connections, then closes both pools. */
  stop(): Promise<void>;
}

export async function startApi(
  env: Readonly<Record<string, string | undefined>>,
  options: ComposeOptions & { port?: number } = {},
): Promise<RunningApi> {
  const config = loadConfig(env); // throws ConfigError; messages name the variable and the rule, never a value
  const runtime = composeApp(config, options);
  const port = options.port ?? config.port;
  const server = await new Promise<Server>((resolve, reject) => {
    const listening = runtime.app.listen(port, (error?: Error) => {
      if (error) reject(error);
      else resolve(listening);
    });
  }).catch(async (error: unknown) => {
    await runtime.close();
    throw error;
  });
  runtime.logger.info("listening", { port: config.port, env: config.env });
  return {
    config,
    runtime,
    server,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.close();
    },
  };
}
