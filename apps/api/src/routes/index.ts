// Every declared route of the API. Later tasks (P1-06 and on) add their route modules to this list; the route
// coverage test (routes/coverage.test.ts) then checks them against what Express really registered.
import type { RouteDefinition } from "./declare.js";
import { listAuditLog } from "./audit.js";
import { health, openapi } from "./system.js";

export const appRoutes: readonly RouteDefinition[] = [health, openapi, listAuditLog];
