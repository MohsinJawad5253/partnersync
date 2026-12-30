import type { Db } from "@partnersync/db";
import type { ResetAuth } from "./auth/reset-token.js";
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
  /** Better Auth, for the two server-side calls of the reset links (P1-09). Fails closed when not configured. */
  readonly auth: ResetAuth;
  /** Every declared route, for the OpenAPI document. */
  readonly routes: readonly RouteDefinition[];
}
