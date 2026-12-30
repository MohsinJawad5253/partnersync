// The one place the web server reads process.env. The result is cached for the life of the process.
//
// Never call this at module load: `next build` imports every route module to collect page data, and the build must not
// need the runtime secrets. The production check happens when the server starts (instrumentation.ts) and again, if
// somehow skipped, on the first request.
import { loadWebConfig, type WebConfig } from "../config";

let cached: WebConfig | undefined;

export function getWebConfig(): WebConfig {
  cached ??= loadWebConfig(process.env);
  return cached;
}

/** Tests only. */
export function resetWebConfigForTests(): void {
  cached = undefined;
}
