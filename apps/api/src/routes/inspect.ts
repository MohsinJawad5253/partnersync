// Route coverage (owner rule 3): compares what Express REALLY registered with what the code declared.
//
// It reads Express's router stack (`app.router.stack`, each layer's `route`, `rawPath` and `slash`). Those are
// internals of the `router` package (2.3.0, via express 5.3.0) and are not a documented API: if an upgrade changes them,
// the self-tests in routes/coverage.test.ts fail instead of the check silently passing.
import { METHODS } from "node:http";
import { isAction } from "@partnersync/domain";
import type { Express } from "express";
import type { RouteDefinition } from "./declare.js";

export interface RegisteredRoute {
  /** Upper-case HTTP method, "*" for `app.all`, "USE" for a path-scoped middleware. */
  method: string;
  path: string;
}

/** A handler mounted outside the declarations (Better Auth in P1-06). It must be listed here with its marking. */
export interface ExternalRoute {
  method: string;
  path: string;
  auth: "public" | "session";
  reason: string;
}

interface LayerLike {
  route?: { path: unknown; methods: Record<string, boolean> };
  handle?: { stack?: LayerLike[] };
  rawPath?: unknown;
  slash?: boolean;
}

function walk(stack: readonly LayerLike[], prefix: string, out: RegisteredRoute[]): void {
  for (const layer of stack) {
    if (layer.route !== undefined) {
      const { path, methods } = layer.route;
      const text = typeof path === "string" ? prefix + path : `${prefix}<non-string path>`;
      // `app.all` registers every method Node knows (this Express version lists them one by one), reported as "*".
      const all =
        methods["_all"] === true || METHODS.every((m) => methods[m.toLowerCase()] === true);
      for (const method of all ? ["*"] : Object.keys(methods)) {
        out.push({ method: method.toUpperCase(), path: text });
      }
      continue;
    }
    // Plain middleware mounted for every path (`app.use(fn)`) cannot answer a request by itself in this app.
    const scoped = layer.slash !== true && layer.rawPath !== "/";
    const scope = typeof layer.rawPath === "string" ? layer.rawPath : "<non-string path>";
    if (layer.handle?.stack !== undefined) {
      walk(layer.handle.stack, scoped ? prefix + scope : prefix, out);
    } else if (scoped) {
      out.push({ method: "USE", path: prefix + scope });
    }
  }
}

export function listRegisteredRoutes(app: Express): RegisteredRoute[] {
  const out: RegisteredRoute[] = [];
  walk((app.router as unknown as { stack: LayerLike[] }).stack, "", out);
  return out;
}

/** Returns a list of problems; empty means every registered route is declared and every declaration is sound. */
export function findRouteProblems(
  app: Express,
  declared: readonly RouteDefinition[],
  external: readonly ExternalRoute[] = [],
): string[] {
  const problems: string[] = [];
  const known = new Set<string>();

  for (const route of declared) {
    const label = `${route.method.toUpperCase()} ${route.path}`;
    known.add(label);
    if (route.auth !== "public" && route.auth !== "session" && route.auth !== "org") {
      problems.push(`${label}: not marked public, session or org`);
    }
    if (route.auth === "org" && !isAction(route.permission)) {
      problems.push(`${label}: org route without a permission from the matrix`);
    }
  }
  for (const route of external) {
    if (route.reason.trim() === "")
      problems.push(`${route.method} ${route.path}: external route without a reason`);
    known.add(`${route.method.toUpperCase()} ${route.path}`);
  }

  const registered = listRegisteredRoutes(app);
  const seen = new Set<string>();
  for (const route of registered) {
    const label = `${route.method} ${route.path}`;
    seen.add(label);
    if (!known.has(label))
      problems.push(
        `${label}: registered but not declared (use defineRoute, or list it as external)`,
      );
  }
  for (const label of known) {
    if (!seen.has(label)) problems.push(`${label}: declared but not registered`);
  }
  return problems;
}
