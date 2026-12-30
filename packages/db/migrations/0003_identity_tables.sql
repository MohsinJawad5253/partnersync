-- Identity tables in schema ps_app, their policies and grants (ADR 0024, ADR 0009).
-- Runs as the migration role, which owns every table. Every table has FORCE ROW LEVEL SECURITY, so the policies
-- below apply to the owner as well as to the product roles. One policy per command and role, never FOR ALL.

-- 1. Tables ---------------------------------------------------------------------------------------------------

-- The tenant root, keyed by id. created_by_user_id has no foreign key (like audit_log.actor_user_id), so history
-- never blocks the removal of a user.
create table ps_app.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now(),
  created_by_user_id text not null,
  constraint organizations_name_check check (
    char_length(name) between 1 and 200 and name !~ '(^[[:space:]])|([[:space:]]$)'
  ),
  constraint organizations_created_by_check check (char_length(created_by_user_id) between 1 and 200)
);

-- One role per person per organisation.
create table ps_app.memberships (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references ps_app.organizations (id) on delete restrict,
  user_id text not null references ps_auth."user" (id) on delete restrict,
  role text not null,
  created_at timestamptz not null default now(),
  constraint memberships_role_check check (role in ('admin', 'program_manager', 'finance', 'viewer')),
  constraint memberships_org_id_key unique (organization_id, id),
  constraint memberships_org_user_key unique (organization_id, user_id)
);
create index memberships_user_id_idx on ps_app.memberships (user_id);

-- Only the SHA-256 hash of the token is stored. invited_email is stored lower-case.
create table ps_app.invitations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references ps_app.organizations (id) on delete restrict,
  invited_email text not null,
  role text not null,
  token_hash bytea not null,
  created_by_user_id text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  accepted_at timestamptz,
  accepted_by_user_id text,
  constraint invitations_role_check check (role in ('admin', 'program_manager', 'finance', 'viewer')),
  constraint invitations_email_lower_check check (invited_email = lower(invited_email)),
  constraint invitations_email_shape_check check (
    char_length(invited_email) between 3 and 320 and invited_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'
  ),
  constraint invitations_token_hash_len_check check (octet_length(token_hash) = 32),
  constraint invitations_token_hash_key unique (token_hash),
  constraint invitations_created_by_check check (char_length(created_by_user_id) between 1 and 200),
  constraint invitations_accepted_pair_check check ((accepted_at is null) = (accepted_by_user_id is null)),
  constraint invitations_org_id_key unique (organization_id, id)
);
create index invitations_org_idx on ps_app.invitations (organization_id);

-- Metadata only, no token (task P1-09 fills in the behaviour). The composite key keeps the membership in the
-- same organisation as the link.
create table ps_app.reset_links (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references ps_app.organizations (id) on delete restrict,
  membership_id uuid not null,
  created_by_user_id text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  cancelled_at timestamptz,
  constraint reset_links_created_by_check check (char_length(created_by_user_id) between 1 and 200),
  constraint reset_links_not_both_check check (used_at is null or cancelled_at is null),
  constraint reset_links_org_id_key unique (organization_id, id),
  constraint reset_links_membership_fk foreign key (organization_id, membership_id)
    references ps_app.memberships (organization_id, id) on delete restrict
);
create index reset_links_membership_idx on ps_app.reset_links (organization_id, membership_id);

-- Append-only. actor_user_id has no foreign key, so the log outlives a user. before and after hold non-personal
-- fields only (ADR 0015): identifiers and roles, never an email or a name.
create table ps_app.audit_log (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references ps_app.organizations (id) on delete restrict,
  actor_user_id text,
  action text not null,
  entity_type text not null,
  entity_id uuid not null,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now(),
  constraint audit_log_action_check check (char_length(action) between 1 and 100),
  constraint audit_log_entity_type_check check (char_length(entity_type) between 1 and 100),
  constraint audit_log_org_id_key unique (organization_id, id)
);
create index audit_log_org_created_idx on ps_app.audit_log (organization_id, created_at);

-- 2. Row-level security ---------------------------------------------------------------------------------------

alter table ps_app.organizations enable row level security;
alter table ps_app.organizations force row level security;
alter table ps_app.memberships enable row level security;
alter table ps_app.memberships force row level security;
alter table ps_app.invitations enable row level security;
alter table ps_app.invitations force row level security;
alter table ps_app.reset_links enable row level security;
alter table ps_app.reset_links force row level security;
alter table ps_app.audit_log enable row level security;
alter table ps_app.audit_log force row level security;

-- 3. Policies: the app role (one organisation, set per transaction) -------------------------------------------
-- A missing or empty app.org_id gives NULL, which matches nothing.

create policy organizations_app_select on ps_app.organizations for select to {{app_role}}
  using (id = NULLIF(current_setting('app.org_id', true), '')::uuid);

create policy memberships_app_select on ps_app.memberships for select to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

create policy invitations_app_select on ps_app.invitations for select to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
create policy invitations_app_insert on ps_app.invitations for insert to {{app_role}}
  with check (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

create policy reset_links_app_select on ps_app.reset_links for select to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

create policy audit_log_app_select on ps_app.audit_log for select to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
create policy audit_log_app_insert on ps_app.audit_log for insert to {{app_role}}
  with check (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- 4. Policies: the definer role (the narrow functions, no organisation filter) --------------------------------
-- Exactly the commands the functions of ps_identity use. These see across organisations, so each function
-- filters by its own arguments and every function is tested with another organisation's ids.

create policy organizations_definer_select on ps_app.organizations for select to {{definer_role}} using (true);
create policy organizations_definer_insert on ps_app.organizations for insert to {{definer_role}} with check (true);

create policy memberships_definer_select on ps_app.memberships for select to {{definer_role}} using (true);
create policy memberships_definer_insert on ps_app.memberships for insert to {{definer_role}} with check (true);

create policy invitations_definer_select on ps_app.invitations for select to {{definer_role}} using (true);
create policy invitations_definer_update on ps_app.invitations for update to {{definer_role}}
  using (true) with check (true);

create policy audit_log_definer_insert on ps_app.audit_log for insert to {{definer_role}} with check (true);

-- 5. Grants ---------------------------------------------------------------------------------------------------
-- The tables are owned by the migration role and closed to PUBLIC (schema default). Only these, nothing more.

grant select on ps_app.organizations, ps_app.memberships, ps_app.invitations, ps_app.reset_links, ps_app.audit_log
  to {{app_role}};
grant insert on ps_app.invitations, ps_app.audit_log to {{app_role}};

grant select, insert on ps_app.organizations to {{definer_role}};
grant select, insert on ps_app.memberships to {{definer_role}};
grant select, update on ps_app.invitations to {{definer_role}};
grant insert on ps_app.audit_log to {{definer_role}};

-- 6. audit_log is append-only ---------------------------------------------------------------------------------
-- UPDATE, DELETE and TRUNCATE are revoked from every role that could hold them. The owner keeps its implicit
-- privileges on purpose: for the owner (and for a superuser) the triggers below are the barrier, and they raise
-- with SQLSTATE 42501. The owner could disable a trigger; migrations are reviewed (ADR 0024, "Limits that stay").
revoke update, delete, truncate on ps_app.audit_log from public, {{app_role}}, {{auth_role}}, {{definer_role}};

create function ps_app.audit_log_append_only() returns trigger
  language plpgsql
  set search_path = pg_catalog, pg_temp
as $$
begin
  raise exception 'ps_app.audit_log is append-only: % is not allowed', tg_op
    using errcode = '42501';
end
$$;
revoke all on function ps_app.audit_log_append_only() from public;

create trigger audit_log_no_update_delete
  before update or delete on ps_app.audit_log
  for each row execute function ps_app.audit_log_append_only();

create trigger audit_log_no_truncate
  before truncate on ps_app.audit_log
  for each statement execute function ps_app.audit_log_append_only();
