import type { Db } from "@partnersync/db";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import type { MembershipResolver, SessionResolver } from "./pipeline.js";
import type { RouteLimits } from "./rate-limit.js";
import type { RouteDefinition } from "./routes/declare.js";

/** Everything a route handler may use besides its own input. Built once in createApp. */
export interface AppDeps {
  readonly config: Config;
  /** The app role. Tenant work goes through `ctx.withOrg`; `db.query` has no organisation and sees no tenant rows. */
  readonly db: Db;
  readonly logger: Logger;
  /** The clock. Domain code never reads the time itself (CLAUDE.md). */
  readonly now: () => Date;
  /** The limiters of the routes that name one (`rateLimit: "invitationPreview"`). Per application, never shared. */
  readonly routeLimits: RouteLimits;
  readonly sessionResolver: SessionResolver;
  readonly membershipResolver: MembershipResolver;
  /** Every declared route, for the OpenAPI document. */
  readonly routes: readonly RouteDefinition[];
}
