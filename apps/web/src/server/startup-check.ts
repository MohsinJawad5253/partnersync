// The start-up check of the web server (called from instrumentation.ts, Node.js runtime only).
//
// Next.js 16.5.3 catches an error thrown by `register()`, prints a stack trace and keeps serving (observed 2026-12-30:
// `NODE_ENV=production node server.mjs` without the variables printed the error and still listened). So in a built app
// this check prints the problems (variable names and rules only, never a value) and ends the process with status 1:
// the server never serves a request with a missing or bad configuration.
import { SOCKET_MARKER } from "./api-proxy/client-address";
import { WebConfigError } from "../config";
import { getWebConfig } from "./env";

export function checkStartup(exit: (code: number) => never = (code) => process.exit(code)): void {
  try {
    const config = getWebConfig();
    if (
      config.env === "production" &&
      config.clientIpSource.kind === "socket" &&
      (globalThis as Record<symbol, unknown>)[SOCKET_MARKER] !== true
    ) {
      // Not an error: without server.mjs no visitor address is sent, so all visitors share one allowance at the API.
      // That is safe but coarse; the line says so once at startup.
      console.warn(
        "CLIENT_IP_SOURCE=socket without server.mjs: no visitor address is sent, so the API rate limits are shared by all visitors",
      );
    }
  } catch (error) {
    console.error(
      error instanceof WebConfigError
        ? error.message
        : "The web server configuration could not be read",
    );
    // A built app (production mode of Next.js) stops for any bad value; `next dev` shows the error and carries on.
    if (process.env["NODE_ENV"] === "production") exit(1);
    throw error;
  }
}
