// The meta-check of the API isolation suite (P1-11): every route the application has needs an isolation case, and every
// case needs a route. The routes are READ from four independent places, so a route added in one of them but not the
// others, or without a case, fails by name:
//   declared    appRoutes (routes/index.ts), what `defineRoute` produced
//   express     what Express really registered (routes/inspect.ts), so a bare `app.get` shows up too
//   openapi     the paths and methods of the served /v1/openapi.json
//   auth        the Better Auth endpoints the mount lets through (auth/endpoints.ts), which Express sees as one wildcard
// Pure functions: the unit test (isolation/route-meta.test.ts) feeds them the real sources and, for the negative cases,
// sources with an extra route.
import { pathParamNames, type RouteDefinition } from "../../routes/declare.js";
import type { RegisteredRoute } from "../../routes/inspect.js";
import type { AllowedAuthEndpoint } from "../../auth/endpoints.js";
import type { CaseRegistry } from "./cases.js";

export interface RouteSources {
  declared: readonly RouteDefinition[];
  registered: readonly RegisteredRoute[];
  openapi: readonly { method: string; path: string }[];
  auth: readonly AllowedAuthEndpoint[];
  authBasePath: string;
}

/** Reads `paths` of an OpenAPI document into method and Express-style path pairs. */
export function openApiOperations(doc: unknown): { method: string; path: string }[] {
  const paths = (doc as { paths?: Record<string, Record<string, unknown>> }).paths ?? {};
  return Object.entries(paths).flatMap(([path, operations]) =>
    Object.keys(operations).map((method) => ({
      method: method.toUpperCase(),
      path: path.replace(/\{([A-Za-z0-9_]+)\}/g, ":$1"),
    })),
  );
}

export const CASES_FILE = "apps/api/src/test-support/isolation/cases-data.ts";

/** All routes as "METHOD /path", with the places that know them. The Better Auth wildcard is replaced by its endpoints. */
export function collectRoutes(sources: RouteSources): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const add = (key: string, place: string): void => {
    const places = found.get(key) ?? new Set<string>();
    places.add(place);
    found.set(key, places);
  };
  for (const r of sources.declared) add(`${r.method.toUpperCase()} ${r.path}`, "declared");
  for (const r of sources.registered) {
    // The mount registers every Better Auth path under one wildcard; its allowed endpoints are listed separately.
    if (r.method === "*" && r.path === `${sources.authBasePath}/*splat`) continue;
    add(`${r.method} ${r.path}`, "express");
  }
  for (const r of sources.openapi) add(`${r.method} ${r.path}`, "openapi");
  for (const e of sources.auth) add(`${e.method} ${sources.authBasePath}${e.path}`, "auth");
  return found;
}

export interface FileReader {
  /** Text of a file by repository-relative path, or undefined when it does not exist. */
  read(path: string): string | undefined;
}

export function findRouteCaseProblems(
  sources: RouteSources,
  cases: CaseRegistry,
  files: FileReader,
): string[] {
  const problems: string[] = [];
  const routes = collectRoutes(sources);
  const declaredByKey = new Map(
    sources.declared.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r]),
  );

  for (const [key, places] of [...routes].sort(([a], [b]) => a.localeCompare(b))) {
    const entry = cases[key];
    if (entry === undefined) {
      problems.push(
        `${key}: no isolation case. Add an entry for it to ${CASES_FILE} (see "Isolation suite" in apps/api/README.md). Known to: ${[...places].sort().join(", ")}`,
      );
    }
    // The sources must agree with each other (auth routes are only in "auth", the blocked GET only in "express").
    if (places.has("declared") && !places.has("express"))
      problems.push(`${key}: declared but not registered in Express`);
    if (places.has("declared") && !places.has("openapi"))
      problems.push(`${key}: declared but missing from /v1/openapi.json`);
    if (places.has("express") && !places.has("declared") && !key.includes("/v1/auth/")) {
      problems.push(`${key}: registered in Express but not declared`);
    }
    if (places.has("openapi") && !places.has("declared"))
      problems.push(`${key}: in /v1/openapi.json but not declared`);
  }
  for (const key of Object.keys(cases).sort()) {
    if (!routes.has(key))
      problems.push(`${key}: an isolation case for a route that no longer exists`);
  }

  for (const [key, entry] of Object.entries(cases)) {
    const route = declaredByKey.get(key);
    if (entry.kind === "covered") {
      if (entry.reason.trim().length < 40)
        problems.push(`${key}: a covered case needs a real reason`);
      if (entry.by.length === 0) problems.push(`${key}: a covered case names no existing test`);
      for (const ref of entry.by) {
        const text = files.read(ref.file);
        if (text === undefined)
          problems.push(`${key}: covered by ${ref.file}, which does not exist`);
        else if (!text.includes(ref.title))
          problems.push(`${key}: ${ref.file} has no test titled like "${ref.title}"`);
      }
    }
    if (route === undefined) continue;
    const hasParams = pathParamNames(route.path).length > 0;
    if (route.auth === "org" && entry.kind !== "org") {
      problems.push(`${key}: an organisation route needs an "org" case (it is "${entry.kind}")`);
    }
    if (hasParams && entry.kind !== "org") {
      problems.push(
        `${key}: a route that takes an id needs an "org" case that tries another organisation's id`,
      );
    }
    if (
      entry.kind === "public" &&
      (route.auth !== "public" || route.body !== undefined || route.params !== undefined)
    ) {
      problems.push(`${key}: only a public route with no input can be a "public" case`);
    }
    if (entry.kind === "org") {
      if (route.auth !== "org")
        problems.push(`${key}: an "org" case needs a route with auth "org"`);
      if (hasParams && (entry.target === undefined || entry.unknown === undefined)) {
        problems.push(
          `${key}: the case needs target() and unknown() because the route takes an id`,
        );
      }
      if (!hasParams && (entry.target !== undefined || entry.unknown !== undefined)) {
        problems.push(`${key}: the route takes no id, so the case must not declare a target`);
      }
      if (route.method === "get" && (entry.listed === undefined || entry.expected === undefined)) {
        problems.push(`${key}: a read needs listed() and expected() so the exact ids are compared`);
      }
    }
  }
  return problems;
}
