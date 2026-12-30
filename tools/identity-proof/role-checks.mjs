// Database-level checks of the app role and the auth role through ONE pooler mode (P1-13). They use the product's own
// wrapper (`createDb` from @partnersync/db) with a pool of ONE connection, so every call after the first reuses the same
// connection: that is how a leaked organisation setting or a leftover prepared statement would show up. The data is the
// two made-up organisations the proof just created (one Admin in each); writes are rolled back.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { describeError } from "./report.mjs";

const MARK = "identity-proof-rollback";

/** Runs fn in a transaction of organisation `org` and always rolls it back (the check keeps its result). */
async function rolledBack(db, org, fn) {
  let result;
  try {
    await db.withOrg(org, async (tx) => {
      result = await fn(tx);
      throw new Error(MARK);
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== MARK) throw error;
  }
  return result;
}

/** The SQLSTATE of the error a promise ends with, or null when it succeeds. */
async function codeOf(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return typeof error?.code === "string" ? error.code : `no-code:${error?.name ?? "error"}`;
  }
}

export async function appRoleChecks({
  report,
  label,
  dist,
  appUrl,
  roles,
  orgA,
  orgB,
  userA,
  userB,
  probeOrgName,
}) {
  const db = dist.db.createDb({ connectionString: appUrl, max: 1, connectionTimeoutMillis: 20000 });
  const name = (text) => `${text} [${label}]`;
  const safe = async (title, fn) => {
    try {
      await fn();
    } catch (error) {
      report.check(name(title), false, describeError(error));
    }
  };
  try {
    await safe("the app role logs in and is not a superuser or BYPASSRLS", async () => {
      const { rows } = await db.query(
        `select current_user as u, r.rolsuper or r.rolbypassrls as strong
         from pg_roles r where r.rolname = current_user`,
      );
      report.check(
        name("the app role logs in and is not a superuser or BYPASSRLS"),
        rows[0]?.u === roles.app && rows[0]?.strong === false,
      );
    });

    await safe("withOrg shows each organisation only its own rows", async () => {
      const a = await db.withOrg(orgA, (tx) =>
        tx.query("select organization_id from ps_app.memberships"),
      );
      const b = await db.withOrg(orgB, (tx) =>
        tx.query("select organization_id from ps_app.memberships"),
      );
      report.check(
        name("withOrg shows each organisation only its own rows (one member each)"),
        a.rows.length === 1 &&
          a.rows.every((r) => r.organization_id === orgA) &&
          b.rows.length === 1 &&
          b.rows.every((r) => r.organization_id === orgB),
        `${a.rows.length} and ${b.rows.length} rows`,
      );
    });

    await safe("alternating organisations on one reused connection", async () => {
      let wrong = 0;
      let switches = 0;
      const count = (tx) => tx.query("select count(*)::int as n from ps_app.memberships");
      for (let i = 0; i < 30; i += 1) {
        const turn = i % 3;
        if (i % 7 === 6) {
          // A failed transaction in the middle must not leave anything behind.
          const code = await codeOf(
            db.withOrg(orgA, (tx) => tx.query("select 1 / 0 from ps_app.memberships")),
          );
          if (code !== "22012") wrong += 1;
        }
        const n =
          turn === 0
            ? (await db.withOrg(orgA, count)).rows[0]?.n
            : turn === 1
              ? (await db.withOrg(orgB, count)).rows[0]?.n
              : (await db.transaction(count)).rows[0]?.n;
        if (n !== (turn === 2 ? 0 : 1)) wrong += 1;
        switches += 1;
      }
      report.check(
        name(
          "30 switches between organization A, organization B and none (with failed transactions between) never leak",
        ),
        wrong === 0,
        `${switches} switches, ${wrong} wrong answers`,
      );
    });

    await safe("another organisation's rows cannot be changed", async () => {
      const update = await rolledBack(db, orgA, (tx) =>
        tx.query("update ps_app.memberships set role = 'viewer' where organization_id = $1", [
          orgB,
        ]),
      );
      const remove = await rolledBack(db, orgA, (tx) =>
        tx.query("delete from ps_app.memberships where organization_id = $1", [orgB]),
      );
      report.check(
        name(
          "under organization A, updating or deleting organization B's membership touches 0 rows",
        ),
        update.rowCount === 0 && remove.rowCount === 0,
        `${update.rowCount} and ${remove.rowCount} rows`,
      );
      const hash = randomBytes(32);
      const insertOther = await codeOf(
        db.withOrg(orgA, (tx) =>
          tx.query(
            `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at)
             values ($1, 'x@example.test', 'viewer', $2, $3, now() + interval '1 day')`,
            [orgB, hash, userA],
          ),
        ),
      );
      const auditOther = await codeOf(
        db.withOrg(orgA, (tx) =>
          tx.query(
            `insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id)
             values ($1, $2, 'proof.probe', 'organization', $1)`,
            [orgB, userA],
          ),
        ),
      );
      report.check(
        name(
          "under organization A, inserting a row for organization B is refused by row-level security",
        ),
        insertOther === "42501" && auditOther === "42501",
        `${insertOther} and ${auditOther}`,
      );
      const own = await rolledBack(db, orgA, (tx) =>
        tx.query(
          `insert into ps_app.invitations (organization_id, invited_email, role, token_hash, created_by_user_id, expires_at)
           values ($1, 'x@example.test', 'viewer', $2, $3, now() + interval '1 day')`,
          [orgA, hash, userA],
        ),
      );
      report.check(
        name("under organization A, inserting a row for organization A works"),
        own.rowCount === 1,
      );
    });

    await safe("no organisation setting is left behind", async () => {
      await db.withOrg(orgA, (tx) => tx.query("select 1"));
      const after = await db.query("select nullif(current_setting('app.org_id', true), '') as v");
      const none = await db.query("select count(*)::int as n from ps_app.memberships");
      report.check(
        name(
          "after a transaction for organization A, the same connection has no organisation set and sees no rows",
        ),
        after.rows[0]?.v === null && none.rows[0]?.n === 0,
      );
      await codeOf(db.withOrg(orgA, (tx) => tx.query("select 1 / 0")));
      const afterError = await db.query(
        "select nullif(current_setting('app.org_id', true), '') as v, (select count(*)::int from ps_app.memberships) as n",
      );
      report.check(
        name("after a failed (rolled back) transaction for organization A, nothing is left set"),
        afterError.rows[0]?.v === null && afterError.rows[0]?.n === 0,
      );
    });

    await safe("no named prepared statements", async () => {
      const rejected = await codeOf(db.query({ name: "ps1", text: "select 1" }));
      const { rows } = await db.query("select count(*)::int as n from pg_prepared_statements");
      report.check(
        name(
          "the wrapper refuses a named prepared statement and no prepared statement exists on the connection",
        ),
        rejected === "no-code:TypeError" && rows[0]?.n === 0,
        `${rejected}, ${rows[0]?.n} statements`,
      );
    });

    await safe("the SECURITY DEFINER functions work as the app role", async () => {
      const fn = (text, values) => db.query(text, values);
      const mine = await fn("select organization_id from ps_identity.list_my_memberships($1)", [
        userA,
      ]);
      const theirs = await fn("select organization_id from ps_identity.list_my_memberships($1)", [
        userB,
      ]);
      const role = await fn("select role from ps_identity.get_membership($1, $2)", [userA, orgA]);
      const foreign = await fn("select role from ps_identity.get_membership($1, $2)", [
        userA,
        orgB,
      ]);
      const members = await fn("select user_id from ps_identity.list_org_members($1, $2)", [
        userA,
        orgA,
      ]);
      const foreignMembers = await fn("select user_id from ps_identity.list_org_members($1, $2)", [
        userA,
        orgB,
      ]);
      report.check(
        name(
          "list_my_memberships, get_membership and list_org_members answer for the caller's own organisation only",
        ),
        mine.rows.length === 1 &&
          mine.rows[0]?.organization_id === orgA &&
          theirs.rows.length === 1 &&
          theirs.rows[0]?.organization_id === orgB &&
          role.rows[0]?.role === "admin" &&
          foreign.rows.length === 0 &&
          members.rows.length === 1 &&
          members.rows[0]?.user_id === userA &&
          foreignMembers.rows.length === 0,
      );
      const preview = await fn("select 1 from ps_identity.preview_invitation($1)", [
        randomBytes(32),
      ]);
      const accept = await fn("select status from ps_identity.accept_invitation($1, $2)", [
        randomBytes(32),
        userA,
      ]);
      report.check(
        name(
          "preview_invitation and accept_invitation answer 'nothing' and 'not_found' for a token nobody issued",
        ),
        preview.rows.length === 0 && accept.rows[0]?.status === "not_found",
      );
      // The name is a marked one: if the app role could execute this (it must not), the row would still be recognised.
      const create = await codeOf(
        fn("select ps_identity.create_organization($1, $2)", [userA, probeOrgName]),
      );
      report.check(
        name("create_organization is refused to the app role (42501), as on hosted"),
        create === "42501",
        String(create),
      );
    });

    await safe("the app role cannot read the Better Auth tables", async () => {
      const codes = [];
      for (const table of ["user", "session", "account", "verification"]) {
        codes.push(await codeOf(db.query(`select 1 from ps_auth."${table}" limit 1`)));
      }
      report.check(
        name("the app role cannot read any ps_auth table (permission denied on all four)"),
        codes.every((c) => c === "42501"),
        codes.join(","),
      );
    });

    await safe("audit_log is append-only for the app role", async () => {
      const codes = [
        await codeOf(
          db.withOrg(orgA, (tx) => tx.query("update ps_app.audit_log set action = action")),
        ),
        await codeOf(db.withOrg(orgA, (tx) => tx.query("delete from ps_app.audit_log"))),
        await codeOf(db.withOrg(orgA, (tx) => tx.query("truncate ps_app.audit_log"))),
      ];
      report.check(
        name("the app role cannot update, delete or truncate the audit log (42501)"),
        codes.every((c) => c === "42501"),
        codes.join(","),
      );
    });
  } finally {
    await db.end().catch(() => undefined);
  }
}

export async function authRoleChecks({ report, label, authUrl, roles }) {
  const name = (text) => `${text} [${label}]`;
  const pool = new pg.Pool({ connectionString: authUrl, max: 1, connectionTimeoutMillis: 20000 });
  pool.on("error", () => undefined);
  try {
    const who = await pool.query(
      `select current_user as u, r.rolsuper or r.rolbypassrls as strong
       from pg_roles r where r.rolname = current_user`,
    );
    report.check(
      name("the auth role logs in and is not a superuser or BYPASSRLS"),
      who.rows[0]?.u === roles.auth && who.rows[0]?.strong === false,
    );
    const own = await codeOf(pool.query('select count(*) from ps_auth."user"'));
    const app = await codeOf(pool.query("select 1 from ps_app.organizations limit 1"));
    const fn = await codeOf(
      pool.query("select ps_identity.get_membership('x', gen_random_uuid())"),
    );
    report.check(
      name(
        "the auth role reads its own tables and nothing of the identity data (42501 on ps_app and ps_identity)",
      ),
      own === null && app === "42501" && fn === "42501",
      `${own},${app},${fn}`,
    );
  } catch (error) {
    report.check(
      name("the auth role checks ran without an unexpected error"),
      false,
      describeError(error),
    );
  } finally {
    await pool.end().catch(() => undefined);
  }
}
