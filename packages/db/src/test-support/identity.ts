// Seed helpers for the identity database tests. Everything is inserted as the superuser of the throwaway database
// (which bypasses row-level security), never through Better Auth. All data is synthetic: users such as
// user1@example.test, organisations such as "Org A".
import { createHash, randomBytes } from "node:crypto";
import type { Fixture } from "./fixture.js";

export type RoleName = "admin" | "program_manager" | "finance" | "viewer";

export const sha256 = (token: string): Buffer => createHash("sha256").update(token).digest();
export const newToken = (): string => randomBytes(32).toString("base64url");

export async function seedUser(
  fx: Fixture,
  id: string,
  email: string,
  name: string = `Name of ${id}`,
): Promise<void> {
  await fx.admin(
    `insert into ps_auth."user" (id, name, email, "emailVerified") values ($1, $2, $3, false)`,
    [id, name, email],
  );
}

export async function seedOrg(fx: Fixture, name: string, createdBy = "seed"): Promise<string> {
  const { rows } = await fx.admin<{ id: string }>(
    "insert into ps_app.organizations (name, created_by_user_id) values ($1, $2) returning id",
    [name, createdBy],
  );
  return rows[0]?.id ?? "";
}

export async function seedMember(
  fx: Fixture,
  orgId: string,
  userId: string,
  role: RoleName = "viewer",
): Promise<string> {
  const { rows } = await fx.admin<{ id: string }>(
    "insert into ps_app.memberships (organization_id, user_id, role) values ($1, $2, $3) returning id",
    [orgId, userId, role],
  );
  return rows[0]?.id ?? "";
}

export interface SeededInvitation {
  id: string;
  token: string;
  hash: Buffer;
}

export async function seedInvitation(
  fx: Fixture,
  orgId: string,
  email: string,
  role: RoleName = "viewer",
  createdBy = "seed",
): Promise<SeededInvitation> {
  const token = newToken();
  const hash = sha256(token);
  const { rows } = await fx.admin<{ id: string }>(
    `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at)
     values ($1, $2, $3, $4, $5, now() + interval '7 days') returning id`,
    [orgId, email, role, hash, createdBy],
  );
  return { id: rows[0]?.id ?? "", token, hash };
}

export async function seedAudit(
  fx: Fixture,
  orgId: string,
  action: string,
  entityId: string,
): Promise<string> {
  const { rows } = await fx.admin<{ id: string }>(
    `insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, after)
     values ($1, 'seed', $2, 'thing', $3, '{"k": "v"}') returning id`,
    [orgId, action, entityId],
  );
  return rows[0]?.id ?? "";
}

export async function seedResetLink(
  fx: Fixture,
  orgId: string,
  membershipId: string,
): Promise<string> {
  const { rows } = await fx.admin<{ id: string }>(
    // token_hash (0007) is the SHA-256 of a random text, so every seeded link has its own.
    `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, token_hash)
     values ($1, $2, 'seed', now() + interval '1 day', sha256(convert_to(gen_random_uuid()::text, 'UTF8')))
     returning id`,
    [orgId, membershipId],
  );
  return rows[0]?.id ?? "";
}

export interface World {
  orgA: string;
  orgB: string;
  /** user1 and user2 are in A only, user3 in B only, user4 in A and B, user5 in none. */
  memberships: Record<string, string>;
  inviteA: SeededInvitation;
  inviteB: SeededInvitation;
  resetA: string;
  resetB: string;
}

/** Two organisations with overlapping members, one invitation, one audit row and one reset link each. */
export async function seedWorld(fx: Fixture): Promise<World> {
  const users: [string, string][] = [
    ["user1", "user1@example.test"],
    ["user2", "user2@example.test"],
    ["user3", "user3@example.test"],
    ["user4", "user4@example.test"],
    ["user5", "user5@example.test"],
  ];
  for (const [id, email] of users) await seedUser(fx, id, email);
  const orgA = await seedOrg(fx, "Org A", "user1");
  const orgB = await seedOrg(fx, "Org B", "user3");
  const memberships: Record<string, string> = {
    "A:user1": await seedMember(fx, orgA, "user1", "admin"),
    "A:user2": await seedMember(fx, orgA, "user2", "viewer"),
    "A:user4": await seedMember(fx, orgA, "user4", "finance"),
    "B:user3": await seedMember(fx, orgB, "user3", "admin"),
    "B:user4": await seedMember(fx, orgB, "user4", "program_manager"),
  };
  const inviteA = await seedInvitation(fx, orgA, "invitee-a@example.test", "viewer", "user1");
  const inviteB = await seedInvitation(fx, orgB, "invitee-b@example.test", "finance", "user3");
  await seedAudit(fx, orgA, "seed.a", orgA);
  await seedAudit(fx, orgB, "seed.b", orgB);
  const resetA = await seedResetLink(fx, orgA, memberships["A:user2"] ?? "");
  const resetB = await seedResetLink(fx, orgB, memberships["B:user3"] ?? "");
  return { orgA, orgB, memberships, inviteA, inviteB, resetA, resetB };
}
