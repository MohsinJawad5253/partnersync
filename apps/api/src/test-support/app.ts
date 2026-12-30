// Helpers for the API tests: a config, fake resolvers, a few declared test routes and a captured log.
// Everything is synthetic (example.test addresses, made-up ids). Nothing here reaches a database.
import { randomBytes } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import type { Db } from "@partnersync/db";
import { ROLES, type Role } from "@partnersync/domain";
import { createApp, type CreateAppOptions } from "../app.js";
import { loadConfig, type Config } from "../config.js";
import { createLogger } from "../logger.js";
import type { MembershipResolver, SessionResolver } from "../pipeline.js";
import { defineRoute, type RouteDefinition } from "../routes/declare.js";

export const ORIGIN = "https://app.example.test";
export const ORG_A = "11111111-1111-4111-8111-111111111111";
export const ORG_B = "22222222-2222-4222-8222-222222222222";

export const randomSecret = () => randomBytes(48).toString("base64");

export function testEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    PS_ENV: "test",
    DATABASE_URL: "postgres://app:app-pass@127.0.0.1:5432/example",
    AUTH_DATABASE_URL: "postgres://auth:auth-pass@127.0.0.1:5432/example",
    BETTER_AUTH_SECRET: randomSecret(),
    BASE_URL: "http://localhost:4000",
    TRUSTED_ORIGINS: ORIGIN,
    SIGNUP_MODE: "invitation",
    ...overrides,
  };
}

export const testConfig = (overrides: Record<string, string | undefined> = {}): Config =>
  loadConfig(testEnv(overrides));

/** A Db that fails if anything touches it: the fake resolvers mean no test route should need one. */
export const noDb: Db = {
  query: () => Promise.reject(new Error("unexpected database use")),
  transaction: () => Promise.reject(new Error("unexpected database use")),
  withOrg: () => Promise.reject(new Error("unexpected database use")),
  end: () => Promise.resolve(),
};

/**
 * Fake session: header `x-test-user` names the user, `x-test-via` is "cookie" (default) or "bearer".
 * No `x-test-user` means signed out.
 */
export const fakeSessions: SessionResolver = async ({ headers }) => {
  const user = headers["x-test-user"];
  if (typeof user !== "string" || user === "") return null;
  return { userId: user, via: headers["x-test-via"] === "bearer" ? "bearer" : "cookie" };
};

export interface FakeMemberships {
  resolver: MembershipResolver;
  /** Changes what the next lookup returns. A caching pipeline would not see it. */
  set(userId: string, organizationId: string, role: Role | null): void;
  /** Every lookup, in order. */
  calls: [string, string][];
}

export function fakeMemberships(initial: [string, string, Role][] = []): FakeMemberships {
  const table = new Map<string, Role>(initial.map(([u, o, r]) => [`${u}|${o}`, r]));
  const calls: [string, string][] = [];
  return {
    calls,
    set(userId, organizationId, role) {
      if (role === null) table.delete(`${userId}|${organizationId}`);
      else table.set(`${userId}|${organizationId}`, role);
    },
    resolver: async (userId, organizationId) => {
      calls.push([userId, organizationId]);
      const role = table.get(`${userId}|${organizationId}`);
      return role === undefined ? null : { membershipId: `m-${userId}`, role };
    },
  };
}

const echo = z.strictObject({
  actorUserId: z.string().optional(),
  organizationId: z.string().optional(),
  role: z.string().optional(),
  via: z.string().optional(),
});

const thing = z.strictObject({ name: z.string().min(1) });

/** Test routes that cover every auth mode and the permission levels of the matrix. */
export const testRoutes: RouteDefinition[] = [
  defineRoute({
    method: "get",
    path: "/v1/test/public",
    summary: "Public read",
    auth: "public",
    response: z.strictObject({ ok: z.literal(true) }),
    handler: () => ({ ok: true as const }),
  }),
  defineRoute({
    method: "post",
    path: "/v1/test/public-change",
    summary: "Public change",
    auth: "public",
    body: thing,
    response: z.strictObject({ ok: z.literal(true) }),
    status: 201,
    handler: () => ({ ok: true as const }),
  }),
  defineRoute({
    method: "get",
    path: "/v1/test/session",
    summary: "Session read",
    auth: "session",
    response: echo,
    handler: (ctx) => ({ actorUserId: ctx.session.userId, via: ctx.session.via }),
  }),
  defineRoute({
    method: "post",
    path: "/v1/test/session",
    summary: "Session change",
    auth: "session",
    body: thing,
    response: echo,
    handler: (ctx) => ({ actorUserId: ctx.session.userId, via: ctx.session.via }),
  }),
  defineRoute({
    method: "get",
    path: "/v1/test/members",
    summary: "Org read, admin only (member.list)",
    auth: "org",
    permission: "member.list",
    query: z.strictObject({ page: z.coerce.number().int().min(1).optional() }),
    response: echo,
    handler: (ctx) => ({
      actorUserId: ctx.org.actorUserId,
      organizationId: ctx.org.organizationId,
      role: ctx.org.role,
    }),
  }),
  defineRoute({
    method: "get",
    path: "/v1/test/org-view",
    summary: "Org read, every role (org.view)",
    auth: "org",
    permission: "org.view",
    response: echo,
    handler: (ctx) => ({ actorUserId: ctx.org.actorUserId, role: ctx.org.role }),
  }),
  defineRoute({
    method: "patch",
    path: "/v1/test/members/:memberId",
    summary: "Org change, admin only (member.change_role)",
    auth: "org",
    permission: "member.change_role",
    params: z.strictObject({ memberId: z.string().min(1) }),
    body: z.strictObject({ role: z.enum(ROLES) }),
    response: echo,
    handler: (ctx) => ({
      actorUserId: ctx.org.actorUserId,
      organizationId: ctx.org.organizationId,
      role: ctx.body.role,
    }),
  }),
  defineRoute({
    method: "get",
    path: "/v1/test/leaky",
    summary: "Returns a field its schema does not list",
    auth: "public",
    response: z.strictObject({ ok: z.literal(true) }),
    handler: () => ({ ok: true as const, secret: "do-not-send" }) as never,
  }),
  defineRoute({
    method: "delete",
    path: "/v1/test/boom/:what",
    summary: "Throws what the path says",
    auth: "public",
    params: z.strictObject({ what: z.string() }),
    handler: (ctx) => {
      throw new Error(`boom ${ctx.params.what}`);
    },
  }),
];

export interface TestApp {
  app: Express;
  /** Parsed JSON log lines. A live array: it grows as requests are made. */
  logs: Record<string, unknown>[];
  /** The raw log text, for "this string appears nowhere" checks. */
  rawLog(): string;
  memberships: FakeMemberships;
}

export function makeTestApp(
  options: Partial<CreateAppOptions> & {
    env?: Record<string, string | undefined>;
    memberships?: FakeMemberships;
  } = {},
): TestApp {
  const lines: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const memberships = options.memberships ?? fakeMemberships();
  const rest: Partial<CreateAppOptions> = { ...options };
  delete (rest as { env?: unknown }).env;
  delete (rest as { memberships?: unknown }).memberships;
  const app = createApp({
    config: options.config ?? testConfig(options.env),
    db: noDb,
    sessionResolver: fakeSessions,
    membershipResolver: memberships.resolver,
    logger: createLogger({
      level: "debug",
      sink: (line) => {
        lines.push(line);
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    }),
    extraRoutes: testRoutes,
    ...rest,
  });
  return { app, memberships, logs, rawLog: () => lines.join("\n") };
}
