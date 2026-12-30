// A small client for the SAME-ORIGIN PROXY of the web app, used by the suite's setup and by tests that need a person or
// a fact quickly (the pages themselves are always driven through the browser). It is a plain Node `fetch` with a cookie
// jar: it sends the cookie the proxy gave it, the right `Origin`, and (for the web server in header mode) a made-up visitor
// address, so each client has its own rate-limit allowance. Everything it handles is made up.
import { randomBytes, randomInt } from "node:crypto";

export const VISITOR_HEADER = "x-e2e-visitor";

/** A made-up address in 10.0.0.0/8 that no other client of this run uses (the proxy names it to the API as the visitor). */
export function newVisitorAddress(): string {
  return `10.${randomInt(1, 255)}.${randomInt(0, 255)}.${randomInt(1, 255)}`;
}

/** A password for a made-up person: random at run time, long enough for the API's rule, never written anywhere. */
export function newPassword(): string {
  return `Pw-${randomBytes(18).toString("base64url")}`;
}

export function newEmail(label: string): string {
  return `${label}.${randomBytes(4).toString("hex")}@example.test`;
}

export interface ApiReply<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

function parseBody(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface Credentials {
  name: string;
  email: string;
  password: string;
}

export class ProxyClient {
  private readonly jar = new Map<string, string>();
  readonly visitor: string;

  constructor(
    readonly origin: string,
    options: { visitor?: string | null } = {},
  ) {
    this.visitor = options.visitor === undefined ? newVisitorAddress() : (options.visitor ?? "");
  }

  async call<T = unknown>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    options: { body?: unknown; org?: string; headers?: Record<string, string> } = {},
  ): Promise<ApiReply<T>> {
    const headers: Record<string, string> = {
      accept: "application/json",
      origin: this.origin,
      ...options.headers,
    };
    if (this.visitor !== "") headers[VISITOR_HEADER] = this.visitor;
    if (options.org !== undefined) headers["x-organization-id"] = options.org;
    if (this.jar.size > 0) {
      headers["cookie"] = [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const response = await fetch(`${this.origin}/api/v1${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";");
      const at = pair.indexOf("=");
      if (at < 1) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      const expired = attributes.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a)) || value === "";
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await response.text();
    return { status: response.status, body: parseBody(text) as T, headers: response.headers };
  }

  /** The cookies this client holds, in the shape Playwright's `context.addCookies` takes (host-only, for `localhost`). */
  cookiesForBrowser(): { name: string; value: string; url: string }[] {
    return [...this.jar].map(([name, value]) => ({ name, value, url: this.origin }));
  }

  async signIn(email: string, password: string): Promise<ApiReply> {
    return this.call("POST", "/auth/sign-in/email", { body: { email, password } });
  }

  async signUp(person: Credentials, invitationToken: string): Promise<ApiReply> {
    return this.call("POST", "/auth/sign-up/email", {
      body: person,
      headers: { "x-invitation-token": invitationToken },
    });
  }

  /** Throws with the status (never the body) when the call did not give the expected status. */
  static expect<T>(reply: ApiReply<T>, status: number, what: string): T {
    if (reply.status !== status) {
      throw new Error(`${what}: expected HTTP ${status}, got ${reply.status}`);
    }
    return reply.body;
  }
}

export interface Invited {
  userId: string;
  email: string;
  name: string;
  password: string;
}

/**
 * Admin `admin` invites a NEW person, who signs up with the invitation and accepts it. Returns the new person's
 * credentials. Each step is a call through the proxy, exactly what the pages do.
 */
export async function inviteNewPerson(
  admin: ProxyClient,
  orgId: string,
  person: { name: string; emailLabel: string; role: string },
): Promise<Invited> {
  const email = newEmail(person.emailLabel);
  const password = newPassword();
  const created = ProxyClient.expect(
    await admin.call<{ token: string }>("POST", "/invitations", {
      org: orgId,
      body: { email, role: person.role },
    }),
    201,
    "create invitation",
  );
  const fresh = new ProxyClient(admin.origin);
  ProxyClient.expect(
    await fresh.signUp({ name: person.name, email, password }, created.token),
    200,
    "sign up from invitation",
  );
  ProxyClient.expect(
    await fresh.call("POST", "/invitations/accept", { body: { token: created.token } }),
    200,
    "accept invitation",
  );
  const me = ProxyClient.expect(
    await fresh.call<{ id: string }>("GET", "/me"),
    200,
    "read own profile",
  );
  return { userId: me.id, email, name: person.name, password };
}
