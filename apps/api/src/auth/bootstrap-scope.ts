// The one explicit path past the sign-up gate (ADR 0004 condition 5, task P1-06).
//
// The bootstrap script (src/bootstrap.ts, run by the owner in their own terminal) creates the first user while
// SIGNUP_MODE=invitation is on. It does so by calling `auth.api.signUpEmail` inside `runInBootstrapScope`. The gate in
// create-auth.ts asks `inBootstrapScope()`.
//
// What makes this unreachable over HTTP: the marker is a module-private Symbol held in an AsyncLocalStorage. It is not
// read from a header, a body field, a query value, a cookie or the environment, and nothing exported here lets a value
// from a request set it. The only importers must be create-auth.ts (the check) and bootstrap.ts (the call): the test in
// `auth/bootstrap-scope.test.ts` fails if any other source file imports this module. A request handled by the same
// process while the script runs has its own async context and does not see the marker.
import { AsyncLocalStorage } from "node:async_hooks";

const MARKER = Symbol("partnersync.bootstrap");
const scope = new AsyncLocalStorage<symbol>();

export function runInBootstrapScope<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run(MARKER, fn);
}

export function inBootstrapScope(): boolean {
  return scope.getStore() === MARKER;
}
