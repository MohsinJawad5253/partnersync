// The registry of table isolation cases (P1-11). ONE ENTRY PER TENANT TABLE, in the order the tables must be seeded
// (foreign keys). `isolation.db.test.ts` reads the tables from the database catalogue and fails by name when a table
// is neither here nor in rls-allowlist.json, so adding a table means adding an entry:
//   { table: "ps_app.things", orgColumn: "organization_id", seed: ..., insert: ... }
// `seed` must give BOTH organisations rows that overlap (same names, same emails, the person that is in both, equal
// timestamps: `s.at`), so a query that forgets the organisation filter returns something visibly wrong.
// `insert` is needed only when the app role may INSERT into the table (the probe reads that from the catalogue and
// fails when it is missing).
import { randomUUID } from "node:crypto";
import { randomToken, sha256, type TableCase } from "./isolation.js";

/** An audit entity id that both organisations use (the same id in two organisations is allowed and must not leak). */
const SHARED_ENTITY = randomUUID();

export const TABLE_CASES: readonly TableCase[] = [
  {
    table: "ps_app.organizations",
    orgColumn: "id",
    seed: async (fx, s) => {
      // The same name for both.
      for (const [id, by] of [
        [s.orgA, s.users.a],
        [s.orgB, s.users.b],
      ] as const) {
        await fx.admin(
          "insert into ps_app.organizations (id, name, created_at, created_by_user_id) values ($1, 'Overlap Org', $2, $3)",
          [id, s.at, by],
        );
      }
    },
  },
  {
    table: "ps_app.memberships",
    orgColumn: "organization_id",
    seed: async (fx, s) => {
      // Same roles in both; u-both is a member of both.
      const rows: [string, string, string, string][] = [
        ["A", s.orgA, s.users.a, "admin"],
        ["A", s.orgA, s.users.both, "finance"],
        ["B", s.orgB, s.users.b, "admin"],
        ["B", s.orgB, s.users.both, "finance"],
      ];
      for (const [label, org, user, role] of rows) {
        const { rows: out } = await fx.admin<{ id: string }>(
          "insert into ps_app.memberships (organization_id, user_id, role, created_at) values ($1, $2, $3, $4) returning id",
          [org, user, role, s.at],
        );
        s.memberships[`${label}:${user}`] = out[0]?.id ?? "";
      }
    },
  },
  {
    table: "ps_app.invitations",
    orgColumn: "organization_id",
    seed: async (fx, s) => {
      // The same invited email and the same role in both organisations (the token hashes differ, they are unique).
      for (const [org, by, only] of [
        [s.orgA, s.users.a, "only-a@example.test"],
        [s.orgB, s.users.b, "only-b@example.test"],
      ] as const) {
        for (const [email, role] of [
          ["shared@example.test", "viewer"],
          [only, "finance"],
        ] as const) {
          await fx.admin(
            `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, created_at, expires_at)
             values ($1, $2, $3, $4, $5, $6, $6::timestamptz + interval '7 days')`,
            [org, email, role, sha256(randomToken()), by, s.at],
          );
        }
      }
    },
    insert: (orgId, s) => ({
      sql: `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at)
            values ($1, 'new@example.test', 'viewer', $2, $3, now() + interval '1 day')`,
      values: [orgId, sha256(randomToken()), s.users.a],
    }),
  },
  {
    table: "ps_app.reset_links",
    orgColumn: "organization_id",
    seed: async (fx, s) => {
      for (const [org, membership, by] of [
        [s.orgA, s.memberships[`A:${s.users.a}`], s.users.a],
        [s.orgB, s.memberships[`B:${s.users.b}`], s.users.b],
      ] as const) {
        await fx.admin(
          `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, created_at, expires_at, token_hash)
           values ($1, $2, $3, $4, $4::timestamptz + interval '1 hour', $5)`,
          [org, membership, by, s.at, sha256(randomToken())],
        );
      }
    },
    insert: (orgId, s) => {
      const label = orgId === s.orgA ? "A" : "B";
      const user = orgId === s.orgA ? s.users.a : s.users.b;
      return {
        sql: `insert into ps_app.reset_links (organization_id, membership_id, created_by_user_id, expires_at, token_hash)
              values ($1, $2, $3, now() + interval '1 hour', $4)`,
        values: [orgId, s.memberships[`${label}:${user}`], user, sha256(randomToken())],
      };
    },
  },
  {
    table: "ps_app.audit_log",
    orgColumn: "organization_id",
    seed: async (fx, s) => {
      // The same action, the same entity id and the same timestamp in both organisations.
      for (const org of [s.orgA, s.orgB]) {
        for (const action of ["seed.shared", "seed.other"]) {
          await fx.admin(
            `insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, after, created_at)
             values ($1, $2, $3, 'thing', $4, '{"k": "v"}', $5)`,
            [org, s.users.both, action, SHARED_ENTITY, s.at],
          );
        }
      }
    },
    insert: (orgId) => ({
      sql: `insert into ps_app.audit_log (organization_id, action, entity_type, entity_id)
            values ($1, 'test.event', 'thing', gen_random_uuid())`,
      values: [orgId],
    }),
  },
];
