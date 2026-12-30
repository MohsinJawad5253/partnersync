// The two public system routes: health and the OpenAPI document.
import { healthResponseSchema } from "@partnersync/contracts";
import { z } from "zod";
import { buildOpenApi } from "../openapi.js";
import { defineRoute } from "./declare.js";

export const health = defineRoute({
  method: "get",
  path: "/v1/health",
  summary: "Liveness check. Does not touch the database.",
  auth: "public",
  response: healthResponseSchema,
  handler: () => ({ status: "ok" as const }),
});

export const openapi = defineRoute({
  method: "get",
  path: "/v1/openapi.json",
  summary: "The OpenAPI 3.1 document, generated from the route declarations.",
  auth: "public",
  // A generic JSON object: the document is built from the declarations and holds no tenant data.
  response: z.record(z.string(), z.unknown()),
  handler: (ctx) => buildOpenApi(ctx.deps.routes),
});
