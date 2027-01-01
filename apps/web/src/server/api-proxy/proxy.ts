// The same-origin API proxy (P1-12): the browser calls `/api/v1/...` on the web origin, this function forwards an
// allowlisted request to ONE fixed upstream and returns the answer. It makes no decision of its own about who may do
// what (the API decides; its refusals are passed through): it only keeps the browser from reaching anything else, keeps
// cross-site pages from acting for a visitor, keeps credentials in the right places and tells the API which visitor it is.
//
// Rules, each tested in proxy.test.ts:
//  - The upstream is `config.apiBaseUrl` + a path rebuilt from the matched allowlist entry. Nothing from the request is
//    ever used as a host, scheme or port. Redirects are never followed (`redirect: "manual"`), and an upstream 3xx is
//    turned into an error: no `Location` reaches the browser.
//  - Request headers sent upstream are built from nothing: only the ones listed below, each validated. `Authorization`,
//    `X-Forwarded-*`, `Forwarded`, `X-Real-IP` and the visitor's own `x-ps-*` headers are not copied. The proxy sets
//    `x-ps-proxy-secret` and `x-ps-client-ip` itself (contracts `proxy.ts`).
//  - Changes (POST, PATCH, DELETE) need `Origin` equal to WEB_ORIGIN, and `Sec-Fetch-Site`, when the browser sends it,
//    must be `same-origin`. The original Origin is passed on, so the API's own CSRF check still runs.
//  - Response headers copied: content-type, retry-after, set-cookie (normalised, cookies.ts). `set-auth-token` and every
//    other header are not copied. Every response carries no-store, no-referrer, nosniff and a locked-down CSP.
//  - The body is read with a size cap, the call has a timeout, the answer has a size cap and must be JSON.
//  - Logs: method, route pattern, status, duration, request id. Never a header, cookie, body, query or raw path.
import type { ProxyLogger } from "../log";
import { silentProxyLogger } from "../log";
import type { WebConfig } from "../../config";
import { CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "@partnersync/contracts";
import { apiSecurityHeaders } from "../security-headers";
import { buildQuery, matchRoute } from "./allowlist";
import { visitorAddress } from "./client-address";
import { normaliseSetCookies } from "./cookies";
import {
  badRequest,
  notFound,
  originRefused,
  tooLarge,
  upstreamFailed,
  upstreamUnexpected,
} from "./errors";

export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
export const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
export const UPSTREAM_TIMEOUT_MS = 10_000;

const BODY_METHODS = new Set(["POST", "PATCH"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ORG_HEADER = /^[A-Za-z0-9-]{1,64}$/;
const INVITATION_TOKEN = /^[A-Za-z0-9_-]{1,256}$/;
const RETRY_AFTER = /^\d{1,6}$/;
const JSON_TYPE = /^application\/json\s*(;|$)/i;

export interface ApiProxyOptions {
  config: WebConfig;
  logger?: ProxyLogger;
  /** Tests inject a fake; production uses the global fetch. */
  fetchImpl?: typeof fetch;
  maxBodyBytes?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  newRequestId?: () => string;
  /** Tests say whether server.mjs stamped the socket address; production reads the process-wide marker. */
  socketStamped?: boolean;
}

type ReadResult = { ok: true; bytes: Uint8Array } | { ok: false };

async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<ReadResult> {
  if (body === null) return { ok: true, bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return { ok: false };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

export function createApiProxy(options: ApiProxyOptions): (request: Request) => Promise<Response> {
  const { config } = options;
  const logger = options.logger ?? silentProxyLogger;
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const maxBody = options.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES;
  const maxResponse = options.maxResponseBytes ?? MAX_RESPONSE_BODY_BYTES;
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const newRequestId = options.newRequestId ?? (() => crypto.randomUUID());
  const production = config.env === "production";

  return async function proxy(request: Request): Promise<Response> {
    const started = performance.now();
    const requestId = newRequestId();
    const method = request.method.toUpperCase();
    let route = "unmatched";
    const done = (response: Response, reason?: string): Response => {
      logger.info("proxy.request", {
        requestId,
        method,
        route,
        status: response.status,
        durationMs: Math.round(performance.now() - started),
        ...(reason !== undefined ? { reason } : {}),
      });
      return response;
    };

    // 1. Path and method: only an exact allowlist entry is forwarded.
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/v1/")) return done(notFound(requestId), "path");
    const matched = matchRoute(method, url.pathname.slice("/api".length));
    if (matched === null) return done(notFound(requestId), "not_allowlisted");
    route = `${matched.route.method} ${matched.route.pattern}`;
    const query = buildQuery(matched.route, url.searchParams);
    if (query === null) return done(badRequest(requestId, "The request is not valid"), "query");

    // 2. CSRF: where did the request come from?
    const fetchSite = request.headers.get("sec-fetch-site");
    const safe = SAFE_METHODS.has(method);
    if (fetchSite !== null && fetchSite !== "same-origin" && !(safe && fetchSite === "none")) {
      return done(originRefused(requestId), "fetch_site");
    }
    const origin = request.headers.get("origin");
    if (!safe && origin !== config.webOrigin) return done(originRefused(requestId), "origin");

    // 3. The body (POST and PATCH only), with a size cap. Other methods send none upstream.
    let body: Uint8Array | undefined;
    if (BODY_METHODS.has(method)) {
      const declared = request.headers.get("content-length");
      if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBody) {
        return done(tooLarge(requestId), "body_size");
      }
      const read = await readBounded(request.body, maxBody);
      if (!read.ok) return done(tooLarge(requestId), "body_size");
      if (read.bytes.byteLength > 0) {
        if (!JSON_TYPE.test(request.headers.get("content-type") ?? "")) {
          return done(badRequest(requestId, "The request body must be JSON"), "body_type");
        }
        body = read.bytes;
      }
    }

    // 4. The upstream request, built from nothing.
    const upstreamHeaders = new Headers({
      accept: "application/json",
      "user-agent": "partnersync-web-proxy",
      "x-request-id": requestId,
    });
    if (body !== undefined) upstreamHeaders.set("content-type", "application/json");
    const cookie = request.headers.get("cookie");
    if (cookie !== null && cookie !== "") upstreamHeaders.set("cookie", cookie);
    const org = request.headers.get("x-organization-id");
    if (org !== null && ORG_HEADER.test(org)) upstreamHeaders.set("x-organization-id", org);
    if (matched.route.invitationHeader === true) {
      const token = request.headers.get("x-invitation-token");
      if (token !== null && INVITATION_TOKEN.test(token)) {
        upstreamHeaders.set("x-invitation-token", token);
      }
    }
    if (origin === config.webOrigin) upstreamHeaders.set("origin", config.webOrigin);
    if (config.proxySecret !== undefined) {
      upstreamHeaders.set(PROXY_SECRET_HEADER, config.proxySecret);
      const address = visitorAddress(request.headers, config.clientIpSource, options.socketStamped);
      if (address !== undefined) upstreamHeaders.set(CLIENT_IP_HEADER, address);
    }

    // 5. Call the API. Never follow a redirect.
    let upstream: Response;
    try {
      upstream = await doFetch(`${config.apiBaseUrl}${matched.upstreamPath}${query}`, {
        method,
        headers: upstreamHeaders,
        ...(body !== undefined ? { body: body as BodyInit } : {}),
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      logger.warn("proxy.upstream_failed", {
        requestId,
        route,
        reason: timedOut ? "timeout" : "network",
        error,
      });
      return done(upstreamFailed(requestId, timedOut), timedOut ? "timeout" : "network");
    }

    if (
      upstream.status < 200 ||
      upstream.status >= 600 ||
      (upstream.status >= 300 && upstream.status < 400)
    ) {
      logger.warn("proxy.upstream_unexpected", { requestId, route, status: upstream.status });
      await upstream.body?.cancel().catch(() => undefined);
      return done(upstreamUnexpected(requestId), "status");
    }

    // 6. The answer: bounded, JSON, headers by allowlist.
    const empty = upstream.status === 204 || upstream.status === 205;
    let payload: Uint8Array | null = null;
    if (!empty) {
      let read: ReadResult;
      try {
        read = await readBounded(upstream.body, maxResponse);
      } catch (error) {
        logger.warn("proxy.upstream_failed", { requestId, route, reason: "body", error });
        return done(upstreamFailed(requestId, false), "network");
      }
      if (!read.ok) {
        logger.warn("proxy.upstream_unexpected", { requestId, route, reason: "too_large" });
        return done(upstreamUnexpected(requestId), "response_size");
      }
      if (read.bytes.byteLength > 0) {
        if (!JSON_TYPE.test(upstream.headers.get("content-type") ?? "")) {
          logger.warn("proxy.upstream_unexpected", { requestId, route, reason: "content_type" });
          return done(upstreamUnexpected(requestId), "content_type");
        }
        payload = read.bytes;
      }
    }

    const headers = new Headers(apiSecurityHeaders());
    headers.set("x-request-id", requestId);
    if (payload !== null) headers.set("content-type", "application/json");
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter !== null && RETRY_AFTER.test(retryAfter)) headers.set("retry-after", retryAfter);
    const rawCookies = upstream.headers.getSetCookie();
    const cookies = normaliseSetCookies(rawCookies, { production });
    for (const line of cookies) headers.append("set-cookie", line);
    if (cookies.length < rawCookies.length) {
      logger.warn("proxy.cookie_dropped", {
        requestId,
        route,
        count: rawCookies.length - cookies.length,
      });
    }

    return done(new Response(payload as BodyInit | null, { status: upstream.status, headers }));
  };
}
