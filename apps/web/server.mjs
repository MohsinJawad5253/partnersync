// Custom Node server for apps/web (https://nextjs.org/docs/app/guides/custom-server, read 2026-12-30).
//
// Why it exists: the per-visitor rate limits (P1-12) need the visitor's address, and a Next.js route handler cannot see
// the TCP socket. Next.js fills `x-forwarded-for` from the socket only when the visitor sent none
// (`req.headers['x-forwarded-for'] ??= remoteAddress`, next/dist/server/base-server.js), so that header cannot be
// trusted. With CLIENT_IP_SOURCE=socket this server first deletes every forwarding header and the visitor's own
// `x-ps-socket-ip`, then writes the real peer address into `x-ps-socket-ip` and sets a process-wide marker; the proxy
// (src/server/api-proxy/client-address.ts) believes that header only when the marker is set.
//
// With CLIENT_IP_SOURCE=header:<name> this server changes nothing except deleting `x-ps-socket-ip`: the platform's header
// is left alone. A platform that cannot run a custom server (the start command is then `next start`) must use the header
// mode, or accept that all visitors share one allowance at the API.
//
// Run: `pnpm --filter @partnersync/web start` (NODE_ENV=production node server.mjs) after `next build`.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const SOCKET_IP_HEADER = "x-ps-socket-ip";
export const SOCKET_MARKER = Symbol.for("partnersync.web.socketIp");

/** Removes what a visitor must not be able to write, and in socket mode stamps the real peer address. */
export function stampRequest(req, mode) {
  Reflect.deleteProperty(req.headers, SOCKET_IP_HEADER);
  if (mode !== "socket") return;
  for (const name of Object.keys(req.headers)) {
    if (name.startsWith("x-forwarded-") || name === "forwarded" || name === "x-real-ip") {
      Reflect.deleteProperty(req.headers, name);
    }
  }
  const peer = req.socket?.remoteAddress;
  if (typeof peer === "string" && peer !== "") req.headers[SOCKET_IP_HEADER] = peer;
}

export function modeFromEnv(env) {
  const value = (env.CLIENT_IP_SOURCE ?? "socket").trim();
  return value === "" || value === "socket" ? "socket" : "header";
}

async function main() {
  const { default: next } = await import("next");
  // WEB_PORT and WEB_HOST, not PORT and HOSTNAME: the API's PORT=4000 is in the same `.env.example` and shells set HOSTNAME.
  const port = Number.parseInt(process.env.WEB_PORT ?? "3000", 10);
  const hostname = process.env.WEB_HOST ?? "127.0.0.1";
  const dev = process.env.NODE_ENV !== "production";
  const mode = modeFromEnv(process.env);
  if (mode === "socket") globalThis[SOCKET_MARKER] = true;

  const app = next({ dev, hostname, port });
  const handle = app.getRequestHandler();
  // `prepare` is Next.js's own start-up call; the lint rule against `.prepare()` guards SQL prepared statements. It
  // runs src/instrumentation.ts: in production a bad configuration stops the start here.
  // eslint-disable-next-line no-restricted-syntax -- not a database statement
  await app.prepare();

  createServer((req, res) => {
    stampRequest(req, mode);
    handle(req, res).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  }).listen(port, hostname, () => {
    console.log(`> web listening on port ${port} (${dev ? "development" : "production"})`);
  });
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error) => {
    // Variable names and rules only (config.ts): never a value.
    console.error(error instanceof Error ? error.message : "The web server could not start");
    process.exitCode = 1;
  });
}
