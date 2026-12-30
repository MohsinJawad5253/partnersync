// A real API (real Better Auth, real database) over a throwaway migrated database, for the *.db.test.ts files.
// Everything is synthetic: example.test addresses, throwaway passwords, random tokens. Nothing here is a secret.
import { randomBytes } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { composeApp, type ComposeOptions, type Runtime } from "../compose.js";
import { loadConfig, type Config } from "../config.js";
import { createLogger } from "../logger.js";
import {
  createFixture,
  requireServices,
  type Fixture,
} from "../../../../packages/db/src/test-support/fixture.js";
import { ORIGIN, testEnv, testRoutes } from "./app.js";

const HIGH_LIMITS = {
  signIn: { limit: 100_000, windowMs: 60_000 },
  signUp: { limit: 100_000, windowMs: 60_000 },
  changePassword: { limit: 100_000, windowMs: 60_000 },
  session: { limit: 100_000, windowMs: 60_000 },
};

const HIGH_ROUTE_LIMITS = {
  invitationPreview: { limit: 100_000, windowMs: 60_000 },
  invitationAccept: { limit: 100_000, windowMs: 60_000 },
  resetLinkCreate: { limit: 100_000, windowMs: 60_000 },
  resetLinkUse: { limit: 100_000, windowMs: 60_000 },
};

export const PASSWORD = "correct-horse-battery-1";
export const OTHER_PASSWORD = "another-long-password-2";

export interface HarnessOptions {
  signupMode?: "open" | "invitation";
  /** Reach the database through the PgBouncer twin (port 6432) instead of directly. */
  pooled?: boolean;
  env?: Record<string, string | undefined>;
  limits?: ComposeOptions["limits"];
  /** Limits of the invitation preview and accept routes (default: out of the way, like `limits`). */
  routeLimits?: ComposeOptions["routeLimits"];
  now?: () => number;
  /** The application clock (invitation expiry and status). */
  clock?: () => Date;
  /** Migrate the fixture (default true). */
  migrate?: boolean;
  /** Pool sizes of the app and auth databases. 1 forces every request to reuse the same connection (P1-11). */
  appPoolSize?: number;
  authPoolSize?: number;
}

export interface Harness {
  fx: Fixture;
  config: Config;
  runtime: Runtime;
  app: Express;
  /** Parsed JSON log lines (a live array) and the raw text. */
  logs: Record<string, unknown>[];
  rawLog(): string;
  /** Every string the test has seen that must never appear in the log (tokens, passwords). Add to it with `watch`. */
  watch(...values: string[]): void;
  watched: string[];
  dispose(): Promise<void>;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  await requireServices({ pooler: true });
  const fx = await createFixture();
  try {
    if (options.migrate !== false) await fx.migrate();
    await fx.setPasswords();
    const pooled = options.pooled ?? false;
    const config = loadConfig(
      testEnv({
        DATABASE_URL: fx.urlFor(fx.roles.app, { pooled }),
        AUTH_DATABASE_URL: fx.urlFor(fx.roles.auth, { pooled }),
        SIGNUP_MODE: options.signupMode ?? "open",
        ...options.env,
      }),
    );
    const lines: string[] = [];
    const logs: Record<string, unknown>[] = [];
    const logger = createLogger({
      level: "debug",
      sink: (line) => {
        lines.push(line);
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    });
    const runtime = composeApp(config, {
      logger,
      // The declared test routes (session and org routes) run behind the REAL session resolver.
      extraRoutes: testRoutes,
      // Tests make many requests from one address: the limits are out of the way unless a test sets its own.
      limits: { ...HIGH_LIMITS, ...options.limits },
      routeLimits: { ...HIGH_ROUTE_LIMITS, ...options.routeLimits },
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.appPoolSize !== undefined ? { appPoolSize: options.appPoolSize } : {}),
      ...(options.authPoolSize !== undefined ? { authPoolSize: options.authPoolSize } : {}),
    });
    const watched: string[] = [];
    return {
      fx,
      config,
      runtime,
      app: runtime.app,
      logs,
      rawLog: () => lines.join("\n"),
      watch: (...values) => void watched.push(...values),
      watched,
      dispose: async () => {
        await runtime.close();
        await fx.dispose();
      },
    };
  } catch (error) {
    await fx.dispose();
    throw error;
  }
}

let counter = 0;
export const uniqueEmail = (prefix = "user"): string =>
  `${prefix}${++counter}-${randomBytes(3).toString("hex")}@example.test`;

export interface SignedUp {
  email: string;
  password: string;
  userId: string;
  /** The signed bearer token (the `set-auth-token` header). */
  bearer: string;
  /** The Cookie header value for the session cookie. */
  cookie: string;
  /** The raw session token as stored in ps_auth.session (the body `token`). */
  rawToken: string;
}

/** `name=value` pairs of every Set-Cookie line that is not an expired deletion, joined as a Cookie header. */
export function cookieHeader(setCookie: string[] | undefined): string {
  const jar = new Map<string, string>();
  for (const line of setCookie ?? []) {
    const [pair = "", ...attrs] = line.split(";").map((s) => s.trim());
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const name = pair.slice(0, eq);
    const expired = attrs.some((a) => /^max-age=0$/i.test(a));
    if (expired || pair.slice(eq + 1) === "") jar.delete(name);
    else jar.set(name, pair.slice(eq + 1));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

export async function signUp(
  h: Harness,
  fields: { email?: string; password?: string; name?: string; invitationToken?: string } = {},
): Promise<SignedUp> {
  const email = fields.email ?? uniqueEmail();
  const password = fields.password ?? PASSWORD;
  const req = request(h.app).post("/v1/auth/sign-up/email").set("Content-Type", "application/json");
  if (fields.invitationToken !== undefined) req.set("x-invitation-token", fields.invitationToken);
  const res = await req.send({ name: fields.name ?? "Test Person", email, password });
  if (res.status !== 200) throw new Error(`sign-up failed with ${res.status}`);
  const body = res.body as { token: string; user: { id: string } };
  const bearer = res.headers["set-auth-token"];
  h.watch(password, body.token, String(bearer));
  return {
    email,
    password,
    userId: body.user.id,
    bearer: String(bearer),
    cookie: cookieHeader(res.get("Set-Cookie")),
    rawToken: body.token,
  };
}

export async function signIn(
  h: Harness,
  email: string,
  password: string = PASSWORD,
): Promise<{ status: number; bearer: string; cookie: string; rawToken: string }> {
  const res = await request(h.app)
    .post("/v1/auth/sign-in/email")
    .set("Content-Type", "application/json")
    .send({ email, password });
  const body = res.body as { token?: string };
  const bearer = String(res.headers["set-auth-token"] ?? "");
  h.watch(bearer, body.token ?? "");
  return {
    status: res.status,
    bearer,
    cookie: cookieHeader(res.get("Set-Cookie")),
    rawToken: body.token ?? "",
  };
}

/** GET /v1/auth/get-session with the given credentials. Returns the status and whether a session came back. */
export async function whoAmI(
  h: Harness,
  credentials: { bearer?: string; cookie?: string },
): Promise<{ status: number; userId: string | null }> {
  const req = request(h.app).get("/v1/auth/get-session");
  if (credentials.bearer !== undefined) req.set("Authorization", `Bearer ${credentials.bearer}`);
  if (credentials.cookie !== undefined) req.set("Cookie", credentials.cookie);
  const res = await req;
  const body = res.body as { user?: { id: string } } | null;
  return { status: res.status, userId: body?.user?.id ?? null };
}

export const trustedOrigin = ORIGIN;
