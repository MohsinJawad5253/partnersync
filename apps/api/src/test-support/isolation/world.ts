// Two organisations with OVERLAPPING data for the API isolation suite (P1-11). Everything is synthetic.
//
//   Same organisation name ("Shared Org"), same invited email (shared@example.test, same role) in both, the same role
//   names, equal timestamps on memberships, invitations and audit rows, the same audit entity id, and people who belong
//   to both organisations: `both` (an Admin in both) and `twin` (a Viewer in A, a Finance member in B).
//
// The CALLERS (people with a real session, signed up through the API) are created once per test file and reused by
// every world; each world has fresh organisations and fresh seeded members, so a test that changes data starts clean.
import { randomBytes, randomUUID } from "node:crypto";
import {
  fingerprint,
  type Fingerprint,
} from "../../../../../packages/db/src/test-support/isolation.js";
import {
  newToken,
  seedMember,
  seedUser,
  sha256,
  type RoleName,
} from "../../../../../packages/db/src/test-support/identity.js";
import { signUp, uniqueEmail, type Harness, type SignedUp } from "../auth-harness.js";

export const AT = "2026-01-02T03:04:05.678901+00:00";
export const SHARED_EMAIL = "shared@example.test";

export interface Callers {
  /** Admin of A only. */
  adminA: SignedUp;
  /** Admin of B only. */
  adminB: SignedUp;
  /** Admin of A and of B. */
  both: SignedUp;
  /** A Viewer in A. */
  viewerA: SignedUp;
  /** Belongs to no organisation. */
  outsider: SignedUp;
}

export async function signUpCallers(h: Harness): Promise<Callers> {
  const [adminA, adminB, both, viewerA, outsider] = await Promise.all(
    ["Admin A", "Admin B", "Both", "Viewer A", "Outsider"].map((name) =>
      signUp(h, { name: `Caller ${name}` }),
    ),
  );
  if (!adminA || !adminB || !both || !viewerA || !outsider) throw new Error("sign-up failed");
  return { adminA, adminB, both, viewerA, outsider };
}

export interface Person {
  userId: string;
  email: string;
}

export interface WorldInvitation {
  id: string;
  email: string;
  role: RoleName;
  token: string;
  expiresAt: string;
}

export interface OrgInfo {
  id: string;
  name: string;
  invitations: WorldInvitation[];
  /** Every audit row the organisation had when the world was built. */
  auditIds: string[];
  resetLinkIds: string[];
  /** Every member's user id. */
  userIds: string[];
  /** Members that belong to this organisation only (callers and seeded people). */
  exclusivePeople: Person[];
}

export interface World {
  c: Callers;
  twin: Person;
  onlyA: Person;
  onlyB: Person;
  A: OrgInfo;
  B: OrgInfo;
  org(which: "A" | "B"): OrgInfo;
  /** Strings that belong to exactly one organisation: none of them may appear in a response about the other. */
  exclusive(which: "A" | "B"): string[];
}

const personOf = (s: SignedUp): Person => ({ userId: s.userId, email: s.email });

async function seeded(h: Harness, label: string): Promise<Person> {
  const person = {
    userId: `seed-${label}-${randomBytes(4).toString("hex")}`,
    email: uniqueEmail(label),
  };
  await seedUser(h.fx, person.userId, person.email, "Shared Person");
  return person;
}

async function createOrg(h: Harness, creator: SignedUp): Promise<string> {
  const { rows } = await h.fx.admin<{ id: string }>(
    "select ps_identity.create_organization($1, 'Shared Org') as id",
    [creator.userId],
  );
  return rows[0]?.id ?? "";
}

async function addInvitation(
  h: Harness,
  org: string,
  email: string,
  role: RoleName,
  createdBy: string,
  days: number,
): Promise<WorldInvitation> {
  const token = newToken();
  const { rows } = await h.fx.admin<{ id: string; expires_at: string }>(
    `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, now() + ($7 || ' days')::interval)
     returning id, to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expires_at`,
    [org, email, role, sha256(token), createdBy, AT, String(days)],
  );
  return {
    id: rows[0]?.id ?? "",
    email,
    role,
    token,
    expiresAt: rows[0]?.expires_at ?? "",
  };
}

export async function buildWorld(h: Harness, c: Callers): Promise<World> {
  const [twin, onlyA, onlyB] = await Promise.all([
    seeded(h, "twin"),
    seeded(h, "onlya"),
    seeded(h, "onlyb"),
  ]);
  const idA = await createOrg(h, c.adminA);
  const idB = await createOrg(h, c.adminB);

  const memberships: Record<string, string> = {};
  const add = async (which: "A" | "B", id: string, userId: string, role: RoleName) => {
    memberships[`${which}:${userId}`] = await seedMember(h.fx, id, userId, role);
  };
  await add("A", idA, c.both.userId, "admin");
  await add("A", idA, c.viewerA.userId, "viewer");
  await add("A", idA, twin.userId, "viewer");
  await add("A", idA, onlyA.userId, "finance");
  await add("B", idB, c.both.userId, "admin");
  await add("B", idB, twin.userId, "finance");
  await add("B", idB, onlyB.userId, "finance");

  // Equal timestamps on everything that has one the seed can set.
  await h.fx.admin("update ps_app.organizations set created_at = $1 where id in ($2, $3)", [
    AT,
    idA,
    idB,
  ]);
  await h.fx.admin(
    "update ps_app.memberships set created_at = $1 where organization_id in ($2, $3)",
    [AT, idA, idB],
  );

  // The same invited email and role in both, one more invitation each that differs (a different expiry and creator).
  const invitationsA = [
    await addInvitation(h, idA, SHARED_EMAIL, "viewer", c.adminA.userId, 7),
    await addInvitation(h, idA, "only-a@example.test", "program_manager", c.adminA.userId, 7),
  ];
  const invitationsB = [
    await addInvitation(h, idB, SHARED_EMAIL, "viewer", c.adminB.userId, 7),
    await addInvitation(h, idB, "only-b@example.test", "finance", c.adminB.userId, 6),
  ];

  // The same audit entity id, action and timestamp in both organisations.
  const entity = randomUUID();
  for (const org of [idA, idB]) {
    for (const action of ["seed.shared", "seed.other"]) {
      await h.fx.admin(
        `insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, after, created_at)
         values ($1, $2, $3, 'thing', $4, '{"k": "v"}', $5)`,
        [org, c.both.userId, action, entity, AT],
      );
    }
  }

  const resetLinkIds: Record<"A" | "B", string[]> = { A: [], B: [] };
  for (const [which, org, person, by] of [
    ["A", idA, onlyA, c.adminA],
    ["B", idB, onlyB, c.adminB],
  ] as const) {
    const { rows } = await h.fx.admin<{ id: string }>(
      `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, created_at, expires_at, token_hash)
       values ($1, $2, $3, $4, now() + interval '1 hour', $5) returning id`,
      [org, memberships[`${which}:${person.userId}`], by.userId, AT, sha256(newToken())],
    );
    resetLinkIds[which].push(rows[0]?.id ?? "");
  }

  const auditIds = async (org: string): Promise<string[]> =>
    (
      await h.fx.admin<{ id: string }>(
        "select id from ps_app.audit_log where organization_id = $1 order by id",
        [org],
      )
    ).rows.map((r) => r.id);

  const A: OrgInfo = {
    id: idA,
    name: "Shared Org",
    invitations: invitationsA,
    auditIds: await auditIds(idA),
    resetLinkIds: resetLinkIds.A,
    userIds: [c.adminA, c.both, c.viewerA].map((p) => p.userId).concat([twin.userId, onlyA.userId]),
    exclusivePeople: [personOf(c.adminA), personOf(c.viewerA), onlyA],
  };
  const B: OrgInfo = {
    id: idB,
    name: "Shared Org",
    invitations: invitationsB,
    auditIds: await auditIds(idB),
    resetLinkIds: resetLinkIds.B,
    userIds: [c.adminB, c.both].map((p) => p.userId).concat([twin.userId, onlyB.userId]),
    exclusivePeople: [personOf(c.adminB), onlyB],
  };
  const world: World = {
    c,
    twin,
    onlyA,
    onlyB,
    A,
    B,
    org: (which) => (which === "A" ? A : B),
    exclusive(which) {
      const org = world.org(which);
      return [
        org.id,
        ...org.invitations.filter((i) => i.email !== SHARED_EMAIL).map((i) => i.email),
        ...org.invitations.flatMap((i) => [i.id, i.token]),
        ...org.auditIds,
        ...org.resetLinkIds,
        ...org.exclusivePeople.flatMap((p) => [p.userId, p.email]),
      ];
    },
  };
  return world;
}

// --- snapshots ----------------------------------------------------------------------------------------------------

const GLOBAL_TABLES = ["ps_auth.user", "ps_auth.account", "ps_auth.verification"];
const TENANT: [string, string][] = [
  ["ps_app.organizations", "id"],
  ["ps_app.memberships", "organization_id"],
  ["ps_app.invitations", "organization_id"],
  ["ps_app.reset_links", "organization_id"],
  ["ps_app.audit_log", "organization_id"],
];

export type Snapshot = Record<string, Fingerprint>;

/** Count and hash of every row of every table a request could change (the sliding session table aside). */
export async function snapshotAll(h: Harness): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const [table] of TENANT) out[table] = await fingerprint(h.fx, table);
  for (const table of GLOBAL_TABLES) out[table] = await fingerprint(h.fx, table);
  return out;
}

/** The rows of one organisation only. */
export async function snapshotOrg(h: Harness, org: string): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const [table, column] of TENANT)
    out[table] = await fingerprint(h.fx, table, { column, value: org });
  return out;
}
