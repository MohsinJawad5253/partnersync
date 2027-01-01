// The links an Admin hands out (P1-12 part 2): the token is in the fragment, never in a path or query, and the origin is the
// configured one. Tokens are made at run time.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildLink } from "./links";

const ORIGIN = "https://app.example.test";
const inviteToken = () => randomBytes(32).toString("base64url");
const resetToken = () =>
  `0b9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f60.1c9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f61.${"A".repeat(24)}`;

describe("buildLink", () => {
  it("an invitation link is <origin>/invite#<token>", () => {
    const token = inviteToken();
    const link = buildLink(ORIGIN, "invite", token);
    expect(link).toBe(`${ORIGIN}/invite#${token}`);
    const url = new URL(link as string);
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe("/invite");
    expect(url.search).toBe("");
    expect(url.hash).toBe(`#${token}`);
  });

  it("a reset link is <origin>/reset#<token> and keeps the dots of the token", () => {
    const token = resetToken();
    const link = buildLink(ORIGIN, "reset", token) as string;
    expect(link).toBe(`${ORIGIN}/reset#${token}`);
    expect(new URL(link).search).toBe("");
    expect(new URL(link).hash).toBe(`#${token}`);
  });

  it("never puts the token in a query: no '?' appears anywhere", () => {
    for (let i = 0; i < 20; i += 1) {
      expect(buildLink(ORIGIN, "invite", inviteToken())).not.toContain("?");
    }
  });

  it("takes the origin from the argument (configuration), including a local http one with a port", () => {
    expect(buildLink("http://localhost:3000", "invite", "abc")).toBe(
      "http://localhost:3000/invite#abc",
    );
  });

  it("refuses an origin that is not a bare http(s) origin", () => {
    for (const origin of [
      "",
      "not a url",
      "ftp://app.example.test",
      "javascript:alert(1)",
      "https://app.example.test/",
      "https://app.example.test/path",
      "https://app.example.test?x=1",
      "https://app.example.test#frag",
      "https://user:pw@app.example.test",
      "//app.example.test",
    ]) {
      expect(buildLink(origin, "invite", "abc"), origin).toBeNull();
    }
  });

  it("refuses a token that would need escaping, is empty, or is too long", () => {
    for (const token of [
      "",
      "a b",
      "a/b",
      "a?b=c",
      "a#b",
      "a%20b",
      "<script>",
      "tok\n",
      "x".repeat(257),
    ]) {
      expect(buildLink(ORIGIN, "invite", token), token).toBeNull();
      expect(buildLink(ORIGIN, "reset", token), token).toBeNull();
    }
  });
});
