// A tiny second web origin (another port on localhost) for the tests that need "a page from somewhere else": a hostile
// page that tries to act with a signed-in person's cookie, and a plain landing page that records what a browser sends
// when a person follows a link from the app to another site. It serves fixed text, never anything of the app.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface SeenByOtherOrigin {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

export interface OtherOrigin {
  origin: string;
  seen: SeenByOtherOrigin[];
  close(): Promise<void>;
}

const PAGE = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Another site</title></head><body>${body}</body></html>`;

export async function startOtherOrigin(): Promise<OtherOrigin> {
  const seen: SeenByOtherOrigin[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({ method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers });
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(PAGE("<h1>Another site</h1><p>This page is not part of PartnerSync.</p>"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://localhost:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
