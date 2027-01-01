import { describe, expect, it } from "vitest";
import { singleAddress, SOCKET_IP_HEADER, visitorAddress } from "./client-address";

const headers = (init: Record<string, string>) => new Headers(init);

describe("singleAddress", () => {
  it("accepts one IPv4 or IPv6 address", () => {
    expect(singleAddress("203.0.113.9")).toBe("203.0.113.9");
    expect(singleAddress(" 2001:db8::1 ")).toBe("2001:db8::1");
    expect(singleAddress("::ffff:203.0.113.9")).toBe("::ffff:203.0.113.9");
  });

  it.each([
    null,
    undefined,
    "",
    " ",
    "1.2.3.4, 5.6.7.8",
    "1.2.3.4:443",
    "[2001:db8::1]",
    "example.test",
    "1.2.3",
    "999.1.1.1",
    "<script>",
    "1".repeat(50),
  ])("refuses %j", (value) => {
    expect(singleAddress(value)).toBeUndefined();
  });
});

describe("visitorAddress", () => {
  it("header mode reads only the named header", () => {
    const source = { kind: "header", name: "x-edge-client" } as const;
    expect(
      visitorAddress(
        headers({
          "x-edge-client": "198.51.100.1",
          "x-forwarded-for": "9.9.9.9",
          [SOCKET_IP_HEADER]: "9.9.9.9",
        }),
        source,
        false,
      ),
    ).toBe("198.51.100.1");
    expect(
      visitorAddress(headers({ "x-forwarded-for": "9.9.9.9" }), source, false),
    ).toBeUndefined();
  });

  it("socket mode trusts the stamp only when server.mjs set the marker", () => {
    const h = headers({ [SOCKET_IP_HEADER]: "203.0.113.9", "x-forwarded-for": "9.9.9.9" });
    expect(visitorAddress(h, { kind: "socket" }, true)).toBe("203.0.113.9");
    expect(visitorAddress(h, { kind: "socket" }, false)).toBeUndefined();
  });

  it("reads the marker from the process by default (off in a test run)", () => {
    expect(
      visitorAddress(headers({ [SOCKET_IP_HEADER]: "203.0.113.9" }), { kind: "socket" }),
    ).toBeUndefined();
  });
});
