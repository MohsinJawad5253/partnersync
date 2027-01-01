// The registry of API isolation cases (P1-11). ONE ENTRY PER ROUTE, keyed by "METHOD /path" exactly as the route is
// declared (`GET /v1/members`, `PATCH /v1/members/:userId`). `isolation/route-meta.test.ts` reads the routes from the
// declarations, from what Express registered, from /v1/openapi.json and from the Better Auth allowlist, and FAILS naming
// the route when one of them has no entry here (and when an entry names a route that no longer exists).
//
// Four kinds of entry:
//   org      A route that works inside the organisation named by the X-Organization-Id header. The generic runner
//            (isolation/routes.db.test.ts) does the same for each: a person who is not a member gets the SAME 404 as for
//            an unknown organisation; the other organisation's id (the `target`) in your own organisation gets the SAME 404
//            as an unknown id; an Admin of both organisations is shown only the organisation of the header; a target that
//            belongs to both changes only the header's organisation; the control request works. After every refused
//            request the whole database is unchanged. Reads must return exactly the organisation's own ids.
//   custom   A route that is not organisation scoped but reaches tenant data (the list of my organisations, accepting an
//            invitation by token). `run` is a test written for it.
//   public   A public route that holds no tenant data. The runner checks that no string of either organisation appears.
//   covered  Already proven by an existing test. Each `by` names a file and a title; the meta-test checks that the file
//            exists and contains that title, so the claim cannot go stale unnoticed. A reason is required.
import type { Test } from "supertest";
import type { Harness, SignedUp } from "../auth-harness.js";
import type { Snapshot, World } from "./world.js";

export type Method = "get" | "post" | "patch" | "delete";

export interface Req {
  method: Method;
  path: string;
  body?: Record<string, unknown>;
}

export interface Tools {
  h: Harness;
  w: World;
  /** `who` null is a signed-out caller; `org` null sends no organisation header. Awaitable (supertest). */
  call(who: SignedUp | null, req: Req, org: string | null): Test;
  all(): Promise<Snapshot>;
  org(id: string): Promise<Snapshot>;
}

export interface OrgCase {
  kind: "org";
  /** What this entry proves, in a line. */
  note: string;
  /** The request for a target (omit `target` for a route that names no id). */
  request(target: string | undefined, w: World): Req;
  /** The id the route acts on, belonging to organisation `which`. Required when the path has a parameter. */
  target?(w: World, which: "A" | "B"): string;
  /** An id of the same shape that exists nowhere. The refusal for another organisation's id must be identical to it. */
  unknown?(): string;
  /** The status of the control request (an Admin, own organisation, own id). */
  okStatus: number;
  /** A person who belongs to both organisations as the target, and the status that gives. Only the header's organisation may change. */
  twin?: { status: number };
  /** Reads: the ids in the response body. */
  listed?(body: unknown): string[];
  /** Reads: the ids the organisation must show, exactly. */
  expected?(t: Tools, which: "A" | "B"): Promise<string[]>;
  /** Extra probes of this route (cursors, writes), run with a fresh world. */
  extra?(t: Tools): Promise<void>;
}

export interface CustomCase {
  kind: "custom";
  note: string;
  run(t: Tools): Promise<void>;
}

export interface PublicCase {
  kind: "public";
  note: string;
  path: string;
}

export interface CoveredCase {
  kind: "covered";
  /** Why this route needs no probe of its own. */
  reason: string;
  /** The existing tests that prove it: a path from the repository root and a string the file must contain. */
  by: { file: string; title: string }[];
}

export type RouteCase = OrgCase | CustomCase | PublicCase | CoveredCase;

// Filled in by cases-data.ts (kept apart so that this file stays about the shape of a case).
export type CaseRegistry = Record<string, RouteCase>;
