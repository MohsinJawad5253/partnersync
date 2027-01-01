// The browser's API client (src/lib/api.ts) against a fake fetch. Tokens are made at run time.
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ApiCallError, createApiClient, isAbort, isApiError } from "./api";

const token = () => randomBytes(32).toString("base64url");
const ORG = "0b9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f60";
const OTHER = "1c9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f61";

interface Sent {
  url: string;
  init: RequestInit;
}

function setup(reply: (sent: Sent) => Response | Promise<Response>) {
  const calls: Sent[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const sent = { url, init };
    calls.push(sent);
    return reply(sent);
  }) as unknown as typeof fetch;
  return { api: createApiClient({ fetchFn }), calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const signal = () => new AbortController().signal;
const header = (sent: Sent, name: string) => (sent.init.headers as Record<string, string>)[name];

describe("every call", () => {
  it("goes to /api/v1 on this origin with the session cookie, no store, no referrer and no redirect", async () => {
    const { api, calls } = setup(() => json({ id: "u1", name: "N", email: "e@example.test" }));
    await api.me({ signal: signal() });
    expect(calls[0]?.url).toBe("/api/v1/me");
    expect(calls[0]?.init).toMatchObject({
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    expect(header(calls[0] as Sent, "Accept")).toBe("application/json");
  });

  it("passes the AbortSignal to fetch and rethrows an abort as such", async () => {
    const controller = new AbortController();
    const { api, calls } = setup((sent) => {
      return new Promise<Response>((_resolve, reject) => {
        (sent.init.signal as AbortSignal).addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    });
    const pending = api.listOrganizations({ signal: controller.signal });
    controller.abort();
    const error = await pending.catch((e: unknown) => e);
    expect(isAbort(error)).toBe(true);
    expect(calls[0]?.init.signal).toBe(controller.signal);
  });

  it("sends X-Organization-Id only when the caller passes orgId", async () => {
    const { api, calls } = setup(() => json({ members: [] }));
    await api.listMembers({ signal: signal(), orgId: ORG });
    await api.me({ signal: signal() }).catch(() => undefined);
    expect(header(calls[0] as Sent, "X-Organization-Id")).toBe(ORG);
    expect(header(calls[1] as Sent, "X-Organization-Id")).toBeUndefined();
  });

  it("never sends a different organisation than the one passed, call after call", async () => {
    const { api, calls } = setup(() => json({ members: [] }));
    await api.listMembers({ signal: signal(), orgId: ORG });
    await api.listMembers({ signal: signal(), orgId: OTHER });
    expect(calls.map((c) => header(c, "X-Organization-Id"))).toEqual([ORG, OTHER]);
  });
});

describe("tokens", () => {
  it("an invitation token is sent in the body of preview and accept, never in the URL", async () => {
    const value = token();
    const { api, calls } = setup((sent) =>
      sent.url.endsWith("preview")
        ? json({
            organizationName: "O",
            role: "viewer",
            maskedEmail: "a***@example.test",
            expiresAt: "2027-01-01T00:00:00.000Z",
          })
        : json({ organizationId: ORG, role: "viewer" }),
    );
    await api.previewInvitation(value, { signal: signal() });
    await api.acceptInvitation(value, { signal: signal() });
    for (const call of calls) {
      expect(call.url).not.toContain(value);
      expect(JSON.parse(call.init.body as string)).toEqual({ token: value });
    }
  });

  it("the sign-up invitation token goes in the x-invitation-token header only", async () => {
    const value = token();
    const { api, calls } = setup(() => json({}));
    await api.signUp(
      { name: "N", email: "e@example.test", password: "x".repeat(12), invitationToken: value },
      { signal: signal() },
    );
    expect(header(calls[0] as Sent, "x-invitation-token")).toBe(value);
    expect(calls[0]?.url).toBe("/api/v1/auth/sign-up/email");
    expect(calls[0]?.init.body as string).not.toContain(value);
  });

  it("a reset token is sent in the body of the use call, never in the URL", async () => {
    const value = token();
    const { api, calls } = setup(() => new Response(null, { status: 204 }));
    await api.useResetLink(value, "x".repeat(12), { signal: signal() });
    expect(calls[0]?.url).toBe("/api/v1/reset-links/use");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      token: value,
      newPassword: "x".repeat(12),
    });
  });

  it("ids go in the path encoded, and the list queries in the query string", async () => {
    const { api, calls } = setup((sent) =>
      sent.url.includes("/invitations?") ? json({ invitations: [], nextCursor: null }) : json({}),
    );
    await api.listInvitations({ signal: signal(), orgId: ORG }, { limit: 20, cursor: "abc" });
    await api.removeMember("a/b c", { signal: signal(), orgId: ORG }).catch(() => undefined);
    expect(calls[0]?.url).toBe("/api/v1/invitations?limit=20&cursor=abc");
    expect(calls[1]?.url).toBe("/api/v1/members/a%2Fb%20c");
  });

  it("never logs", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const { api } = setup((sent) => (sent.url.endsWith("preview") ? json({}, 500) : json({}, 429)));
    await api.previewInvitation(token(), { signal: signal() }).catch(() => undefined);
    await api.acceptInvitation(token(), { signal: signal() }).catch(() => undefined);
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe("errors", () => {
  it("turns a contract error into status, code, request id, details and Retry-After", async () => {
    const { api } = setup(() =>
      json(
        {
          error: {
            code: "rate_limited",
            message: "Too many",
            requestId: "req-12345",
            details: { a: "b" },
          },
        },
        429,
        { "retry-after": "30" },
      ),
    );
    const error = await api.me({ signal: signal() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiCallError);
    expect(error).toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfter: 30,
      requestId: "req-12345",
      details: { a: "b" },
    });
  });

  it("reads Better Auth's own error body ({ code, message }) too", async () => {
    const { api } = setup(() => json({ code: "INVALID_EMAIL_OR_PASSWORD", message: "x" }, 401));
    const error = await api
      .signIn("e@example.test", "pw", { signal: signal() })
      .catch((e: unknown) => e);
    expect(isApiError(error, "INVALID_EMAIL_OR_PASSWORD")).toBe(true);
    expect(error).toMatchObject({ status: 401 });
  });

  it("a failure with no usable body still has a status and a code", async () => {
    const { api } = setup(() => new Response("<html>", { status: 503 }));
    const error = await api.me({ signal: signal() }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 503, code: "http_503", retryAfter: null });
  });

  it("a network failure is status 0, code network, with no detail of the cause", async () => {
    const { api } = setup(() => {
      throw new TypeError("fetch failed: connect ECONNREFUSED 10.0.0.9:443");
    });
    const error = (await api.me({ signal: signal() }).catch((e: unknown) => e)) as ApiCallError;
    expect(error).toMatchObject({ status: 0, code: "network" });
    expect(error.message).not.toContain("10.0.0.9");
  });

  it("an answer that does not match the contract is an error, not a crash", async () => {
    const { api } = setup(() => json({ unexpected: true }));
    const error = await api.me({ signal: signal() }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "bad_response" });
  });

  it("a Retry-After that is not a number is ignored", async () => {
    const { api } = setup(() =>
      json({ error: { code: "rate_limited", message: "m", requestId: "r" } }, 429, {
        "retry-after": "tomorrow",
      }),
    );
    const error = await api.me({ signal: signal() }).catch((e: unknown) => e);
    expect(error).toMatchObject({ retryAfter: null });
  });
});

describe("answers", () => {
  it("no session is null, a session is its user", async () => {
    const none = setup(() => json(null));
    expect(await none.api.getSession({ signal: signal() })).toBeNull();
    const some = setup(() =>
      json({ session: { id: "s" }, user: { id: "u", name: "N", email: "e@example.test" } }),
    );
    expect((await some.api.getSession({ signal: signal() }))?.user.name).toBe("N");
  });

  it("204 is undefined", async () => {
    const { api } = setup(() => new Response(null, { status: 204 }));
    expect(await api.removeMember("u1", { signal: signal(), orgId: ORG })).toBeUndefined();
  });
});
