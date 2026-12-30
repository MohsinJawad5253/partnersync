// A fake API for the proxy tests: a real node:http server on a random local port that records what it receives and
// answers what the test tells it to. Everything is synthetic.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { loadWebConfig, type WebConfig } from "../config";

export interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface Reply {
  status?: number;
  headers?: Record<string, string | string[]>;
  body?: string;
  /** Wait this long before answering (timeout tests). */
  delayMs?: number;
}

export interface FakeUpstream {
  origin: string;
  received: Received[];
  /** What to answer next time (default: 200 `{}` JSON). */
  reply: (received: Received) => Reply;
  close(): Promise<void>;
}

export async function startFakeUpstream(): Promise<FakeUpstream> {
  const received: Received[] = [];
  const upstream: FakeUpstream = {
    origin: "",
    received,
    reply: () => ({}),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: Received = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      received.push(entry);
      const reply = upstream.reply(entry);
      const send = () => {
        const headers = reply.headers ?? { "content-type": "application/json" };
        res.writeHead(reply.status ?? 200, headers);
        res.end(reply.body ?? "{}");
      };
      if (reply.delayMs !== undefined) setTimeout(send, reply.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  upstream.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return upstream;
}

export const WEB_ORIGIN = "https://app.example.test";

/** A random secret (made at run time, never a literal in the repository). */
export const randomSecret = (): string => randomBytes(36).toString("base64url");

export function testWebConfig(
  apiBaseUrl: string,
  overrides: Record<string, string | undefined> = {},
): WebConfig {
  return loadWebConfig({
    PS_ENV: "development",
    API_BASE_URL: apiBaseUrl,
    WEB_ORIGIN,
    CLIENT_IP_SOURCE: "socket",
    PROXY_SHARED_SECRET: randomSecret(),
    ...overrides,
  });
}
