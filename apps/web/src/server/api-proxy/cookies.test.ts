import { describe, expect, it } from "vitest";
import { normaliseSetCookie, normaliseSetCookies } from "./cookies";

const dev = { production: false };
const prod = { production: true };

describe("normaliseSetCookie", () => {
  it("keeps name, value, Max-Age, Expires and Path of a good cookie", () => {
    expect(
      normaliseSetCookie(
        "better-auth.session_token=abc.def%3D; Max-Age=604800; Expires=Wed, 06 Jan 2027 10:00:00 GMT; Path=/; HttpOnly; SameSite=Lax",
        dev,
      ),
    ).toBe(
      "better-auth.session_token=abc.def%3D; Max-Age=604800; Expires=Wed, 06 Jan 2027 10:00:00 GMT; Path=/; HttpOnly; SameSite=Lax",
    );
  });

  it("removes Domain in any spelling, so the cookie stays host-only", () => {
    for (const attribute of [
      "Domain=example.test",
      "domain=.example.test",
      "DOMAIN=",
      " Domain = a.b ",
    ]) {
      const out = normaliseSetCookie(`a=b; ${attribute}; Path=/`, dev);
      expect(out, attribute).not.toMatch(/domain/i);
    }
  });

  it("a deleted cookie (Max-Age=0) stays a deletion", () => {
    expect(normaliseSetCookie("a=; Max-Age=0; Path=/", dev)).toBe(
      "a=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
    );
  });

  it("SameSite: Strict stays, everything else becomes Lax", () => {
    expect(normaliseSetCookie("a=b; SameSite=Strict", dev)).toContain("SameSite=Strict");
    for (const value of ["None", "Lax", "bogus", ""]) {
      expect(normaliseSetCookie(`a=b; SameSite=${value}`, dev), value).toContain("SameSite=Lax");
    }
    expect(normaliseSetCookie("a=b", dev)).toContain("SameSite=Lax");
  });

  it("Secure in production and with the __Secure- and __Host- prefixes", () => {
    expect(normaliseSetCookie("a=b", dev)).not.toContain("Secure");
    expect(normaliseSetCookie("a=b", prod)).toContain("; Secure");
    expect(normaliseSetCookie("__Secure-a=b", dev)).toContain("; Secure");
    expect(normaliseSetCookie("__Host-a=b; Path=/", dev)).toContain("; Secure");
  });

  it("does not pass attributes it does not know (Partitioned, Priority, a second Path)", () => {
    const out = normaliseSetCookie("a=b; Partitioned; Priority=High; Foo=bar", dev) ?? "";
    expect(out).toBe("a=b; Path=/; HttpOnly; SameSite=Lax");
  });

  it.each([
    "",
    "novalue",
    "=x",
    "bad name=x",
    "a=b\r\nSet-Cookie: c=d",
    "a=b\0",
    `a=${"x".repeat(5000)}`,
  ])("drops %j", (line) => {
    expect(normaliseSetCookie(line, dev)).toBeNull();
  });

  it("normaliseSetCookies keeps the good ones in order", () => {
    expect(normaliseSetCookies(["a=1", "=bad", "b=2"], dev)).toEqual([
      "a=1; Path=/; HttpOnly; SameSite=Lax",
      "b=2; Path=/; HttpOnly; SameSite=Lax",
    ]);
  });
});
