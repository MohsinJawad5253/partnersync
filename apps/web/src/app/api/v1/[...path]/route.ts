// The same-origin API proxy as a Next.js route handler (https://nextjs.org/docs/app/api-reference/file-conventions/route,
// read 2026-12-30). All logic is in src/server/api-proxy/proxy.ts; this file only supplies the configuration. Every
// method is exported so that anything but an allowlisted (method, path) pair gets the proxy's own 404 in the contract
// error shape instead of Next.js's page.
import { getWebConfig } from "../../../../server/env";
import { createProxyLogger } from "../../../../server/log";
import { createApiProxy } from "../../../../server/api-proxy/proxy";

// Never cached, never prerendered: every call goes to the API.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const logger = createProxyLogger();
let handler: ((request: Request) => Promise<Response>) | undefined;

function handle(request: Request): Promise<Response> {
  // Built on the first request, not at import: `next build` imports this module and must not need the runtime secrets.
  handler ??= createApiProxy({ config: getWebConfig(), logger });
  return handler(request);
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
export const OPTIONS = handle;
