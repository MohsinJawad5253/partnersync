import { describe, expect, it, vi } from "vitest";
import { createSessionResolver, isBearerRequest } from "./session-resolver.js";

function fakeAuth(
  answer: { user: { id: string } } | null,
  cookies: string[] = [],
): { auth: never; calls: { headers: Headers; returnHeaders?: boolean }[] } {
  const calls: { headers: Headers; returnHeaders?: boolean }[] = [];
  const getSession = vi.fn(async (input: { headers: Headers; returnHeaders?: boolean }) => {
    calls.push(input);
    const headers = new Headers();
    for (const cookie of cookies) headers.append("set-cookie", cookie);
    // Better Auth's session carries the whole user; the resolver passes name and email on for GET /v1/me.
    const response =
      answer === null
        ? null
        : {
            user: {
              ...answer.user,
              name: `Name of ${answer.user.id}`,
              email: `${answer.user.id}@example.test`,
            },
          };
    return { headers, response };
  });
  return { auth: { api: { getSession } } as never, calls };
}

describe("isBearerRequest", () => {
  it.each([
    ["Bearer abc.def", true],
    ["bearer abc.def", true],
    ["BEARER   abc", true],
    ["Bearer", false],
    ["Bearer ", false],
    ["Basic abc", false],
    ["Token abc", false],
    ["", false],
  ])("%j -> %s", (value, expected) => {
    expect(isBearerRequest({ authorization: value })).toBe(expected);
  });
  it("is false without an Authorization header", () => {
    expect(isBearerRequest({})).toBe(false);
  });
});

describe("createSessionResolver", () => {
  it("returns null when Better Auth finds no session (none, expired, revoked)", async () => {
    const { auth } = fakeAuth(null);
    expect(await createSessionResolver(auth)({ headers: { cookie: "a=b" } })).toBeNull();
  });

  it("reports a cookie session, with the cookies Better Auth wants set (a sliding session)", async () => {
    const { auth, calls } = fakeAuth({ user: { id: "u1" } }, [
      "better-auth.session_token=new; Max-Age=604800",
    ]);
    const session = await createSessionResolver(auth)({ headers: { cookie: "a=b", host: "x" } });
    expect(session).toEqual({
      userId: "u1",
      via: "cookie",
      user: { name: "Name of u1", email: "u1@example.test" },
      setCookies: ["better-auth.session_token=new; Max-Age=604800"],
    });
    expect(calls[0]?.headers.get("cookie")).toBe("a=b");
    expect(calls[0]?.returnHeaders).toBe(true);
  });

  it("reports a bearer session, and Better Auth never sees the cookie of such a request", async () => {
    const { auth, calls } = fakeAuth({ user: { id: "u2" } }, ["better-auth.session_token=x"]);
    const session = await createSessionResolver(auth)({
      headers: { authorization: "Bearer abc.def", cookie: "better-auth.session_token=valid.sig" },
    });
    // no setCookies for a bearer caller
    expect(session).toEqual({
      userId: "u2",
      via: "bearer",
      user: { name: "Name of u2", email: "u2@example.test" },
    });
    expect(calls[0]?.headers.get("cookie")).toBeNull();
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer abc.def");
  });

  it("a non-bearer Authorization scheme does not make the request a bearer one", async () => {
    const { auth, calls } = fakeAuth({ user: { id: "u3" } });
    const session = await createSessionResolver(auth)({
      headers: { authorization: "Basic abc", cookie: "a=b" },
    });
    expect(session?.via).toBe("cookie");
    expect(calls[0]?.headers.get("cookie")).toBe("a=b");
  });

  it("lets a database failure through (the route answers 500, never 'no session')", async () => {
    const auth = { api: { getSession: async () => Promise.reject(new Error("db down")) } } as never;
    await expect(createSessionResolver(auth)({ headers: {} })).rejects.toThrow("db down");
  });
});
