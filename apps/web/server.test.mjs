// The stamping logic of the custom server (server.mjs). No Next.js, no network.
import { describe, expect, it } from "vitest";
import { modeFromEnv, SOCKET_IP_HEADER, SOCKET_MARKER, stampRequest } from "./server.mjs";
import {
  SOCKET_IP_HEADER as PROXY_SIDE_HEADER,
  SOCKET_MARKER as PROXY_SIDE_MARKER,
} from "./src/server/api-proxy/client-address";

const request = (headers, remoteAddress) => ({
  headers: { ...headers },
  socket: { remoteAddress },
});

describe("stampRequest", () => {
  it("socket mode: drops every forwarding header and a forged stamp, then writes the peer address", () => {
    const req = request(
      {
        "x-forwarded-for": "9.9.9.9",
        "x-forwarded-host": "evil.example.test",
        forwarded: "for=9.9.9.9",
        "x-real-ip": "9.9.9.9",
        [SOCKET_IP_HEADER]: "9.9.9.9",
        accept: "application/json",
      },
      "203.0.113.7",
    );
    stampRequest(req, "socket");
    expect(req.headers).toEqual({ accept: "application/json", [SOCKET_IP_HEADER]: "203.0.113.7" });
  });

  it("header mode: leaves the platform's header alone but always drops a forged stamp", () => {
    const req = request(
      {
        "x-forwarded-for": "198.51.100.4",
        "x-real-ip": "198.51.100.5",
        [SOCKET_IP_HEADER]: "9.9.9.9",
      },
      "10.0.0.1",
    );
    stampRequest(req, "header");
    expect(req.headers).toEqual({ "x-forwarded-for": "198.51.100.4", "x-real-ip": "198.51.100.5" });
  });

  it("socket mode with no peer address writes nothing (the proxy then sends no address)", () => {
    const req = request({ [SOCKET_IP_HEADER]: "9.9.9.9" }, undefined);
    stampRequest(req, "socket");
    expect(req.headers).toEqual({});
  });
});

describe("modeFromEnv and the names shared with the proxy", () => {
  it("defaults to socket; header:<name> is header mode", () => {
    expect(modeFromEnv({})).toBe("socket");
    expect(modeFromEnv({ CLIENT_IP_SOURCE: "" })).toBe("socket");
    expect(modeFromEnv({ CLIENT_IP_SOURCE: "socket" })).toBe("socket");
    expect(modeFromEnv({ CLIENT_IP_SOURCE: "header:x-client-address" })).toBe("header");
  });

  it("uses the same header name and marker as src/server/api-proxy/client-address.ts", () => {
    expect(SOCKET_IP_HEADER).toBe(PROXY_SIDE_HEADER);
    expect(SOCKET_MARKER).toBe(PROXY_SIDE_MARKER);
  });
});
