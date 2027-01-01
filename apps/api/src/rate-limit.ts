// In-memory fixed-window rate limiter (P1-05), for P1-06 (sign-in) and P1-08 (invitation preview and accept).
//
// Limits (ADR 0025): one instance on the free tier, so counts live in this process. With several instances the limit
// is per instance. Memory is bounded by `maxKeys`: when the table is full, expired windows are dropped first and then
// the oldest keys (so an attacker with very many addresses can flush a key; that is the price of a fixed memory use).
//
// The key is the client address Express reports (`req.ip`). With `trust proxy` off (the default) that is the socket
// address and X-Forwarded-For is ignored; with a hop count N it is the address N hops from the front, read from the
// right of X-Forwarded-For. Source: https://expressjs.com/en/guide/behind-proxies.html (checked 2026-12-30).
//
// Behind the web proxy (P1-12) every request arrives from the proxy's own address, so the proxy sends the visitor's
// address in `x-ps-client-ip` together with the shared secret in `x-ps-proxy-secret`. `visitorAddress` believes the first
// only when the second matches (constant time); otherwise nothing changes. TRUST_PROXY behaves exactly as before.
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "@partnersync/contracts";
import type { Request, RequestHandler } from "express";
import { ApiError } from "./errors.js";

export interface RateLimiterOptions {
  /** Requests allowed per key in one window. */
  limit: number;
  windowMs: number;
  /** Milliseconds since the epoch. Injected so tests control time. */
  now?: () => number;
  /** Upper bound on tracked keys. Default 10 000. */
  maxKeys?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** Whole seconds until the window ends (at least 1 when blocked). */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  hit(key: string): RateLimitResult;
  /** Number of keys currently tracked. */
  size(): number;
}

interface Window {
  start: number;
  count: number;
}

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const { limit, windowMs } = options;
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError("limit must be a positive integer");
  if (!Number.isInteger(windowMs) || windowMs < 1)
    throw new RangeError("windowMs must be a positive integer");
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? 10_000;
  const windows = new Map<string, Window>();

  function makeRoom(at: number): void {
    for (const [key, window] of windows) {
      if (at - window.start >= windowMs) windows.delete(key);
    }
    if (windows.size < maxKeys) return;
    // Still full of live windows: drop the oldest tenth (Map keeps insertion order).
    let toDrop = Math.max(1, Math.floor(maxKeys / 10));
    for (const key of windows.keys()) {
      if (toDrop-- <= 0) break;
      windows.delete(key);
    }
  }

  return {
    hit(key) {
      const at = now();
      let window = windows.get(key);
      if (window === undefined || at - window.start >= windowMs) {
        if (window === undefined && windows.size >= maxKeys) makeRoom(at);
        window = { start: at, count: 0 };
        windows.delete(key); // re-insert so the key becomes the newest
        windows.set(key, window);
      }
      window.count += 1;
      const allowed = window.count <= limit;
      return {
        allowed,
        remaining: Math.max(0, limit - window.count),
        retryAfterSeconds: Math.max(1, Math.ceil((window.start + windowMs - at) / 1000)),
      };
    },
    size: () => windows.size,
  };
}

/**
 * Limits of declared routes, by name (P1-08). A route names its limit (`rateLimit: "invitationPreview"`) instead of
 * holding a limiter, so every application instance (and every test app) gets its own counters; a limiter created at
 * module load would be shared by all of them. Per address and per process, like the sign-in limits (auth/mount.ts).
 */
export const ROUTE_LIMIT_DEFAULTS = Object.freeze({
  /** A person opens an invitation link once or twice; a script that tries tokens is slowed down. */
  invitationPreview: { limit: 30, windowMs: 10 * 60_000 },
  /** Accepting needs a session, so this guards the signed-in guesser. Few honest retries are needed. */
  invitationAccept: { limit: 10, windowMs: 10 * 60_000 },
  /** An Admin creates a reset link now and then (P1-09). The route needs an Admin session, so this is a modest cap. */
  resetLinkCreate: { limit: 20, windowMs: 10 * 60_000 },
  /** Using a link is public (the secret is the credential): few honest tries, and a script that guesses is slowed. */
  resetLinkUse: { limit: 10, windowMs: 10 * 60_000 },
});

export type RouteLimitName = keyof typeof ROUTE_LIMIT_DEFAULTS;
export type RouteLimits = Record<RouteLimitName, RateLimiter>;
export type RouteLimitOptions = Partial<
  Record<RouteLimitName, Pick<RateLimiterOptions, "limit" | "windowMs">>
>;

/** One limiter per named route limit. `now` (milliseconds) is injected so tests control the window. */
export function createRouteLimiters(
  overrides: RouteLimitOptions = {},
  now?: () => number,
): RouteLimits {
  return Object.fromEntries(
    (Object.keys(ROUTE_LIMIT_DEFAULTS) as RouteLimitName[]).map((name) => [
      name,
      createRateLimiter({
        ...ROUTE_LIMIT_DEFAULTS[name],
        ...overrides[name],
        ...(now !== undefined ? { now } : {}),
      }),
    ]),
  ) as RouteLimits;
}

/** Expands an IPv6 address to eight hextets, or null when it is not one. */
function hextets(ip: string): string[] | null {
  const [head = "", tail, ...rest] = ip.split("::");
  if (rest.length > 0) return null;
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const all = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill("0"), ...right];
  return all.every((h) => /^[0-9a-f]{1,4}$/i.test(h)) ? all.map((h) => h.toLowerCase()) : null;
}

/**
 * The key for an address. IPv4-mapped IPv6 (`::ffff:1.2.3.4`) becomes the IPv4 address. Other IPv6 addresses are
 * keyed by their /64 prefix, because one subscriber usually holds a whole /64 and could otherwise rotate addresses.
 */
export function clientKey(ip: string | undefined): string {
  if (ip === undefined || ip === "") return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1] !== undefined) return mapped[1];
  if (!ip.includes(":")) return ip;
  const parts = hextets(ip);
  return parts === null ? ip : `${parts.slice(0, 4).join(":")}::/64`;
}

/** SHA-256 of both sides, so the comparison takes the same time whatever the lengths and the first difference. */
function secretsEqual(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * The address a request is counted under (P1-12).
 *
 * - No `proxySecret` configured, no `x-ps-proxy-secret` header, or a header that does not match: exactly what Express
 *   reports as `req.ip` (the socket address, or the address `TRUST_PROXY` hops from the front of X-Forwarded-For). A
 *   visitor who sends `x-ps-client-ip` straight to the API therefore gets nothing for it.
 * - The header matches the secret (only the web proxy knows it): the address in `x-ps-client-ip`, when it is a single
 *   valid IPv4 or IPv6 address. The proxy took it from its own configured source, never from a header the visitor
 *   wrote (apps/web/README.md). An invalid or repeated value falls back to `req.ip`.
 *
 * The secret is compared in constant time and never logged or echoed.
 */
export function visitorAddress(
  req: Pick<Request, "ip" | "headers">,
  proxySecret: string | undefined,
): string | undefined {
  if (proxySecret === undefined || proxySecret === "") return req.ip;
  const given = req.headers[PROXY_SECRET_HEADER];
  if (typeof given !== "string" || !secretsEqual(given, proxySecret)) return req.ip;
  const claimed = req.headers[CLIENT_IP_HEADER];
  if (typeof claimed !== "string" || claimed.length > 45 || isIP(claimed) === 0) return req.ip;
  return claimed;
}

/**
 * Throws ApiError rate_limited (429, with Retry-After) when the visitor is over the limit. `proxySecret` is
 * `config.proxySecret`; it has no default, so a caller cannot forget it.
 */
export function enforceRateLimit(
  limiter: RateLimiter,
  req: Pick<Request, "ip" | "headers">,
  proxySecret: string | undefined,
): void {
  const result = limiter.hit(clientKey(visitorAddress(req, proxySecret)));
  if (!result.allowed) {
    throw new ApiError("rate_limited", "Too many requests. Try again later.", {
      "Retry-After": String(result.retryAfterSeconds),
    });
  }
}

/** Express middleware form of `enforceRateLimit`, for handlers mounted outside the declarations (Better Auth, P1-06). */
export function rateLimitMiddleware(
  limiter: RateLimiter,
  proxySecret: string | undefined,
): RequestHandler {
  return (req, _res, next) => {
    try {
      enforceRateLimit(limiter, req, proxySecret);
      next();
    } catch (error) {
      next(error);
    }
  };
}
