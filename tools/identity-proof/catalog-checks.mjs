// Checks that read the catalogue as the admin role (P1-13): roles, ownership, grants, the CI inventory checks and the
// Supabase Data API roles. No data is created or changed here.
const FUNCTIONS = {
  list_my_memberships: "ps_identity.list_my_memberships(text)",
  get_membership: "ps_identity.get_membership(text, uuid)",
  list_org_members: "ps_identity.list_org_members(text, uuid)",
  preview_invitation: "ps_identity.preview_invitation(bytea)",
  accept_invitation: "ps_identity.accept_invitation(bytea, text)",
  create_organization: "ps_identity.create_organization(text, text)",
};
const APP_MAY_EXECUTE = [
  "list_my_memberships",
  "get_membership",
  "list_org_members",
  "preview_invitation",
  "accept_invitation",
];

/** Before anything is changed: server version and the limits of the admin role. */
export async function preflightChecks({ admin, report, target }) {
  const version = (await admin.query("show server_version")).rows[0].server_version;
  report.check(
    "Postgres major version is 17, the same as the local Docker twin",
    String(version).split(".")[0] === "17",
    `server_version ${version}`,
  );
  const me = (
    await admin.query(
      `select current_user as name, rolsuper, rolcreaterole, rolbypassrls, rolcreatedb
       from pg_roles where rolname = current_user`,
    )
  ).rows[0];
  report.check(
    "the admin role is not a superuser and can create roles (the same limits as Supabase's postgres)",
    !me.rolsuper && me.rolcreaterole,
    `superuser=${me.rolsuper} createrole=${me.rolcreaterole}`,
  );
  report.info(
    `admin role: bypassrls=${me.rolbypassrls} createdb=${me.rolcreatedb} (${target === "local" ? "local stand-in" : "hosted"})`,
  );
  return me.name;
}

/** Roles after the migrations: attributes, who owns what, who may execute what. */
export async function roleChecks({ admin, report, roles, adminName }) {
  // `adminName` is the role the proof runs as: it must own every identity table.
  const { rows } = await admin.query(
    `select rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
     from pg_roles where rolname = any($1)`,
    [[roles.app, roles.auth, roles.definer]],
  );
  const byName = new Map(rows.map((r) => [r.rolname, r]));
  for (const [kind, name] of Object.entries(roles)) {
    const r = byName.get(name);
    const login = kind !== "definer";
    const clean =
      r !== undefined &&
      !r.rolsuper &&
      !r.rolbypassrls &&
      !r.rolcreaterole &&
      !r.rolcreatedb &&
      !r.rolreplication &&
      r.rolcanlogin === login;
    report.check(
      `the ${kind} role exists, ${login ? "can log in" : "cannot log in (NOLOGIN)"} and has no superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION`,
      clean,
      r === undefined ? "missing" : `login=${r.rolcanlogin}`,
    );
  }

  const owners = (
    await admin.query(
      `select pg_get_userbyid(c.relowner) as owner, count(*)::int as n
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('ps_app', 'ps_auth', 'ps_meta') and c.relkind in ('r', 'p')
       group by 1`,
    )
  ).rows;
  report.check(
    "every identity table is owned by the admin role, not by a product role",
    owners.length === 1 && owners[0].owner === adminName,
    owners.map((o) => `${o.n} tables`).join(", "),
  );

  const fns = (
    await admin.query(
      `select count(*)::int as n,
              count(*) filter (where pg_get_userbyid(p.proowner) = $1 and p.prosecdef)::int as ok
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ps_identity'`,
      [roles.definer],
    )
  ).rows[0];
  report.check(
    "the six ps_identity functions are SECURITY DEFINER and owned by the definer role",
    fns.n === 6 && fns.ok === 6,
    `${fns.ok} of ${fns.n}`,
  );

  const exec = async (role, signature) =>
    (
      await admin.query("select has_function_privilege($1::text, $2::text, 'EXECUTE') as ok", [
        role,
        signature,
      ])
    ).rows[0].ok;
  const appOk = [];
  for (const f of APP_MAY_EXECUTE) appOk.push(await exec(roles.app, FUNCTIONS[f]));
  report.check(
    "the app role may execute the five ps_identity functions it needs",
    appOk.every(Boolean),
    `${appOk.filter(Boolean).length} of 5`,
  );
  report.check(
    "the app role may NOT execute create_organization (the migration role only)",
    !(await exec(roles.app, FUNCTIONS.create_organization)),
  );
  const authAny = [];
  for (const f of Object.values(FUNCTIONS)) authAny.push(await exec(roles.auth, f));
  report.check(
    "the auth role may execute no ps_identity function",
    authAny.every((v) => !v),
  );

  // Read from the table's own ACL, not with has_table_privilege: a role that is a member of a predefined role such as
  // pg_write_all_data would show UPDATE and DELETE through that membership, which says nothing about this table's grants.
  const audit = (
    await admin.query(
      `select a.privilege_type
       from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
       where c.oid = 'ps_app.audit_log'::regclass and a.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE')`,
    )
  ).rows;
  const triggers = (
    await admin.query(
      "select count(*)::int as n from pg_trigger where tgrelid = 'ps_app.audit_log'::regclass and not tgisinternal",
    )
  ).rows[0].n;
  report.check(
    "audit_log is append-only: no ACL entry (not even the owner's) grants UPDATE, DELETE or TRUNCATE, and both triggers exist",
    audit.length === 0 && triggers === 2,
    `${audit.length} privileges, ${triggers} triggers`,
  );
}

/**
 * The two introspection checks CI runs (packages/db inventory.ts), run against this project. Problems about a schema
 * that is not ours (Supabase's own schemas, `public`) are INFO, not FAIL: they say nothing about the identity tables.
 */
export async function inventoryChecks({ admin, report, roles, dist }) {
  const allowlist = await dist.db.loadAllowlist();
  // "role X: has CREATE on schema S" about a schema that is not a ps_* schema (public, Supabase's own) is not about us.
  const isOurs = (problem) => !/has CREATE on schema (?!ps_)/.test(problem);
  const rls = await dist.db.checkRlsInventory(admin, allowlist);
  const ours = rls.filter((p) => p.startsWith("ps_"));
  report.check(
    "every ps_* table has row-level security enabled and forced, and a policy (the CI inventory check)",
    ours.length === 0,
    `${ours.length} problems`,
  );
  const fn = await dist.db.checkFunctionInventory(admin, {
    definerRole: roles.definer,
    appRole: roles.app,
  });
  const fnOurs = fn.filter(isOurs);
  report.check(
    "the function inventory holds: SECURITY DEFINER, definer-owned, fixed search_path, no PUBLIC execute, no CREATE or ps_auth rights for the definer",
    fnOurs.length === 0,
    `${fnOurs.length} problems`,
  );
  const ledger = rls.filter((p) => p.startsWith("identity_proof.")).length;
  if (ledger > 0) {
    report.info(
      "identity_proof.runs is this proof's own ledger (run ids only, no tenant data, no privilege for any other role): it is not a tenant table and is left out of the inventory",
    );
  }
  const others = rls.length - ours.length - ledger + (fn.length - fnOurs.length);
  if (others > 0) {
    report.info(
      `${others} inventory note(s) about schemas that are not ours (Supabase's own, or public) are ignored`,
    );
  }
  for (const p of [...ours, ...fnOurs]) report.info(`inventory problem: ${p}`);
}

/**
 * The Supabase Data API roles (anon, authenticated; locally two stand-in names) must reach none of our schemas. USAGE on
 * a schema and any privilege on a table are failures. EXECUTE on a function without USAGE on its schema cannot be used,
 * so it is only reported.
 */
export async function dataApiChecks({ admin, report, dataApiRoles }) {
  const existing = (
    await admin.query("select rolname from pg_roles where rolname = any($1)", [dataApiRoles])
  ).rows.map((r) => r.rolname);
  if (existing.length === 0) {
    report.info("the Data API roles do not exist here (not Supabase): the grants check is skipped");
    return;
  }
  const schemas = ["ps_app", "ps_auth", "ps_identity", "ps_meta", "identity_proof"];
  for (const role of existing) {
    const usage = (
      await admin.query(
        "select count(*)::int as n from unnest($2::text[]) s where has_schema_privilege($1::text, s, 'USAGE, CREATE')",
        [role, schemas],
      )
    ).rows[0].n;
    const tables = (
      await admin.query(
        `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = any($2) and c.relkind in ('r', 'p', 'v', 'm', 'S')
           and (has_table_privilege($1::text, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
                or (c.relkind <> 'S' and has_any_column_privilege($1::text, c.oid, 'SELECT, INSERT, UPDATE')))`,
        [role, schemas],
      )
    ).rows[0].n;
    report.check(
      "a Data API role has no privilege on any identity schema or table",
      usage === 0 && tables === 0,
      `${usage} schemas, ${tables} tables`,
    );
    const funcs = (
      await admin.query(
        `select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'ps_identity' and has_function_privilege($1::text, p.oid, 'EXECUTE')`,
        [role],
      )
    ).rows[0].n;
    if (funcs > 0) {
      report.info(
        `a Data API role holds EXECUTE on ${funcs} ps_identity function(s) but no USAGE on the schema, so it cannot call them`,
      );
    }
  }
}
