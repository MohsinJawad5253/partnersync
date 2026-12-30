-- Roles and schemas (P1-02, ADR 0009).
-- Runs as a non-superuser with CREATEROLE (the Supabase `postgres` role). Role names are placeholders that the
-- runner replaces after validating them. No passwords here: they are set outside the migrations.

-- 1. Create the roles that are missing. Existing roles are kept as they are and checked below.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = '{{app_role}}') then
    create role {{app_role}} login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
  end if;
  if not exists (select 1 from pg_roles where rolname = '{{auth_role}}') then
    create role {{auth_role}} login nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
  end if;
  if not exists (select 1 from pg_roles where rolname = '{{definer_role}}') then
    create role {{definer_role}} nologin nosuperuser nocreatedb nocreaterole nobypassrls noreplication;
  end if;
end
$$;

-- 2. Check the attributes of all three, whether just created or already there. A role with extra power would
-- silently defeat row-level security, so this stops the migration and names the role and the attribute.
do $$
declare
  r record;
begin
  for r in
    select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
    from pg_roles
    where rolname in ('{{app_role}}', '{{auth_role}}', '{{definer_role}}')
  loop
    if r.rolsuper then
      raise exception 'role % must not be SUPERUSER', r.rolname;
    end if;
    if r.rolbypassrls then
      raise exception 'role % must not have BYPASSRLS', r.rolname;
    end if;
    if r.rolcreaterole then
      raise exception 'role % must not have CREATEROLE', r.rolname;
    end if;
    if r.rolcreatedb then
      raise exception 'role % must not have CREATEDB', r.rolname;
    end if;
    if r.rolreplication then
      raise exception 'role % must not have REPLICATION', r.rolname;
    end if;
    if r.rolname = '{{definer_role}}' and r.rolcanlogin then
      raise exception 'role % must not be able to log in (NOLOGIN)', r.rolname;
    end if;
  end loop;
end
$$;

-- 3. The migration role must be able to SET ROLE to the definer, to hand function ownership to it. PostgreSQL 16
-- and later: a role that creates a role gets ADMIN on it but neither INHERIT nor SET, so grant them.
do $$
begin
  grant {{definer_role}} to current_user with inherit true, set true;
exception
  when insufficient_privilege then
    raise exception 'the migration role % cannot administer the existing role %: grant it with ADMIN OPTION (as a superuser, GRANT % TO % WITH ADMIN OPTION) and run again',
      current_user, '{{definer_role}}', '{{definer_role}}', current_user;
end
$$;

-- 4. Schemas. Owned by the migration role, closed to PUBLIC, opened role by role.
create schema if not exists ps_auth;
create schema if not exists ps_app;
create schema if not exists ps_identity;

revoke all on schema ps_auth, ps_app, ps_identity from public;

grant usage on schema ps_app, ps_identity to {{app_role}};
grant usage on schema ps_auth to {{auth_role}};
grant usage on schema ps_app, ps_identity, ps_auth to {{definer_role}};
