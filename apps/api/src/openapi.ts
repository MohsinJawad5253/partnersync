// OpenAPI 3.1 document built from the route declarations (P1-05).
//
// Schemas come from Zod's own converter, `z.toJSONSchema` (Zod 4.6.7, https://zod.dev/json-schema, checked 2026-12-30),
// with its default target "draft-2020-12", which is the JSON Schema dialect OpenAPI 3.1 uses
// (https://spec.openapis.org/oas/v3.1.0#schema-object). No extra library. Inputs are converted with io "input" and
// responses with io "output". Anything JSON Schema cannot express becomes `{}` (unrepresentable: "any") instead of
// failing the whole document.
import { ERROR_STATUS, ORGANIZATION_HEADER, errorBodySchema } from "@partnersync/contracts";
import { z } from "zod";
import { CHANGING_METHODS } from "./pipeline.js";
import { pathParamNames, type RouteDefinition } from "./routes/declare.js";

export const API_VERSION = "0.0.0";
/** The exact cookie name is chosen by the auth integration (P1-06), which should update this description. */
const COOKIE_NAME = "session";

type JsonObject = Record<string, unknown>;

function jsonSchema(schema: z.ZodType, io: "input" | "output"): JsonObject {
  const converted = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as JsonObject;
  // OpenAPI 3.1 sets the dialect once for the whole document, so each schema drops its own `$schema`.
  delete converted["$schema"];
  return converted;
}

/** `/v1/invitations/:token` becomes `/v1/invitations/{token}`. */
export function openApiPath(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

const DESCRIPTIONS: Partial<Record<number, string>> = {
  400: "The request is not valid",
  401: "No valid session",
  403: "Not allowed",
  404: "Not found (also returned to a caller who is not a member of the organisation)",
  409: "Conflict with the current state (for example invitation_not_pending, invitation_used, already_member)",
  410: "The invitation has expired or was revoked",
  413: "The request body is too large",
  429: "Too many requests",
  500: "Unexpected error",
};

/** The error statuses a route can answer, from its declaration. */
export function errorStatuses(route: RouteDefinition): number[] {
  const statuses = new Set<number>([ERROR_STATUS.internal]);
  if (route.params || route.query || route.body) statuses.add(ERROR_STATUS.validation_failed);
  if (route.body) statuses.add(ERROR_STATUS.payload_too_large);
  if (route.auth !== "public") statuses.add(ERROR_STATUS.unauthenticated);
  if (CHANGING_METHODS.has(route.method.toUpperCase()))
    statuses.add(ERROR_STATUS.origin_not_allowed);
  if (route.auth === "org") {
    statuses.add(ERROR_STATUS.invalid_organization_header);
    statuses.add(ERROR_STATUS.forbidden);
    statuses.add(ERROR_STATUS.not_found);
  }
  if (route.rateLimit) statuses.add(ERROR_STATUS.rate_limited);
  for (const code of route.errors ?? []) statuses.add(ERROR_STATUS[code]);
  return [...statuses].sort();
}

function parameters(route: RouteDefinition): JsonObject[] {
  const out: JsonObject[] = [];
  const params = route.params === undefined ? undefined : jsonSchema(route.params, "input");
  for (const name of pathParamNames(route.path)) {
    const properties = (params?.["properties"] ?? {}) as Record<string, unknown>;
    out.push({ name, in: "path", required: true, schema: properties[name] ?? {} });
  }
  if (route.query !== undefined) {
    const query = jsonSchema(route.query, "input");
    const required = new Set((query["required"] as string[] | undefined) ?? []);
    for (const [name, schema] of Object.entries(
      (query["properties"] ?? {}) as Record<string, unknown>,
    )) {
      out.push({ name, in: "query", required: required.has(name), schema });
    }
  }
  return out;
}

function security(route: RouteDefinition): JsonObject[] {
  if (route.auth === "public") return [];
  if (route.auth === "session") return [{ cookieAuth: [] }, { bearerAuth: [] }];
  return [
    { cookieAuth: [], organizationHeader: [] },
    { bearerAuth: [], organizationHeader: [] },
  ];
}

function operation(route: RouteDefinition): JsonObject {
  const responses: JsonObject = {};
  if (route.response !== undefined) {
    responses[String(route.status)] = {
      description: "Success",
      content: { "application/json": { schema: jsonSchema(route.response, "output") } },
    };
  } else {
    responses["204"] = { description: "Success, no content" };
  }
  for (const status of errorStatuses(route)) {
    responses[String(status)] = {
      description: DESCRIPTIONS[status] ?? "Error",
      content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
    };
  }
  const parameterList = parameters(route);
  return {
    summary: route.summary,
    ...(parameterList.length > 0 ? { parameters: parameterList } : {}),
    ...(route.body !== undefined
      ? {
          requestBody: {
            required: true,
            content: { "application/json": { schema: jsonSchema(route.body, "input") } },
          },
        }
      : {}),
    responses,
    // An empty list means "no authentication needed" and overrides any default.
    security: security(route),
    ...(route.permission !== undefined ? { "x-permission": route.permission } : {}),
  };
}

export function buildOpenApi(routes: readonly RouteDefinition[]): JsonObject {
  const paths: Record<string, JsonObject> = {};
  for (const route of routes) {
    const path = openApiPath(route.path);
    (paths[path] ??= {})[route.method] = operation(route);
  }
  return {
    openapi: "3.1.0",
    info: { title: "PartnerSync API", version: API_VERSION },
    paths,
    components: {
      schemas: { Error: jsonSchema(errorBodySchema, "output") },
      securitySchemes: {
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: COOKIE_NAME,
          description:
            "Session cookie. Requests that change data must also carry an Origin header in the server's trusted origins.",
        },
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Session token (mobile and scripts).",
        },
        organizationHeader: {
          type: "apiKey",
          in: "header",
          name: ORGANIZATION_HEADER,
          description: "The organisation id (UUID). The only place the organisation is read from.",
        },
      },
    },
  };
}
