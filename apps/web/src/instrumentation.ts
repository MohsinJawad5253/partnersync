// Runs once when the Next.js server starts (https://nextjs.org/docs/app/guides/instrumentation, read 2026-12-30).
// It checks the configuration: in production a missing or bad value ends the process with status 1 before the first
// request (src/server/startup-check.ts says why `register` cannot just throw). Node.js runtime only; the dynamic import
// keeps Node-only code out of the Edge bundle, as the Next.js docs advise.
export async function register(): Promise<void> {
  if (process.env["NEXT_RUNTIME"] !== "nodejs") return;
  const { checkStartup } = await import("./server/startup-check");
  checkStartup();
}
