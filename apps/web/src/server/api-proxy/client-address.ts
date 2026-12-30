// The visitor's address as the proxy tells it to the API (P1-12), for per-visitor rate limits.
//
// What a visitor can forge is never used:
//   - `CLIENT_IP_SOURCE=header:<name>`: that ONE header, which the hosting platform sets and overwrites on every request
//     (an operator decision; which header, if any, is UNVERIFIED until a platform is chosen, README "Rate limits").
//     It must hold exactly one valid IPv4 or IPv6 address, else no address is sent.
//   - `CLIENT_IP_SOURCE=socket`: the TCP peer address. Next.js does not give a route handler the socket, and its own
//     `x-forwarded-for` keeps a value the visitor sent (`req.headers['x-forwarded-for'] ??= remoteAddress`, read in
//     next/dist/server/base-server.js, 2026-12-30). So the custom server (server.mjs) deletes every forwarding header,
//     writes the peer address into SOCKET_IP_HEADER and sets a process-wide marker. Without that marker this module
//     ignores SOCKET_IP_HEADER (a visitor could have written it) and no address is sent.
// No address: the API falls back to the address it sees (the web server's), so all visitors share one allowance. That is
// the safe failure.
import { isIP } from "node:net";
import type { ClientIpSource } from "../../config";

/** Written by server.mjs only. The proxy deletes it from every request that did not come through server.mjs. */
export const SOCKET_IP_HEADER = "x-ps-socket-ip";
export const SOCKET_MARKER = Symbol.for("partnersync.web.socketIp");

/** One address and nothing else (no list, no port, no brackets, no zone). */
export function singleAddress(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 45 || isIP(trimmed) === 0) return undefined;
  return trimmed;
}

export function visitorAddress(
  headers: Headers,
  source: ClientIpSource,
  socketStamped: boolean = (globalThis as Record<symbol, unknown>)[SOCKET_MARKER] === true,
): string | undefined {
  if (source.kind === "header") return singleAddress(headers.get(source.name));
  return socketStamped ? singleAddress(headers.get(SOCKET_IP_HEADER)) : undefined;
}
