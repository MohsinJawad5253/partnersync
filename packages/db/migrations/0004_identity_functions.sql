-- The six SECURITY DEFINER functions of ADR 0024, in schema ps_identity. Nothing else is added here: a new function
-- needs the ADR changed first.
--
-- Every function: SECURITY DEFINER, owned by the definer role, SET search_path = pg_catalog, pg_temp, every object
-- schema-qualified, no dynamic SQL, EXECUTE revoked from PUBLIC. None takes an email or an SQL fragment.
-- Runs as the migration role. The definer gets CREATE on the schema for this transaction only, so that the
-- migration role (a member of the definer role) can hand each function over; CREATE is revoked again at the end.

grant create on schema ps_identity to {{definer_role}};

-- list_my_memberships(p_user_id) -> the organisations of that user and the user's role in each.
create function ps_identity.list_my_memberships(p_user_id text)
  returns table (organization_id uuid, organization_name text, role text)
  language sql stable security definer
  set search_path = pg_catalog, pg_temp
as $$
  select m.organization_id, o.name, m.role
  from ps_app.memberships m
  join ps_app.organizations o on o.id = m.organization_id
  where m.user_id = p_user_id
  order by o.name, m.organization_id
$$;

-- get_membership(p_user_id, p_organization_id) -> zero or one row: the membership of that user in that organisation.
create function ps_identity.get_membership(p_user_id text, p_organization_id uuid)
  returns table (membership_id uuid, role text)
  language sql stable security definer
  set search_path = pg_catalog, pg_temp
as $$
  select m.id, m.role
  from ps_app.memberships m
  where m.user_id = p_user_id and m.organization_id = p_organization_id
$$;

-- list_org_members(p_user_id, p_organization_id) -> the members of the organisation, but only when p_user_id is a
-- member of it; otherwise zero rows. Reads three columns of ps_auth."user": id, name, email.
create function ps_identity.list_org_members(p_user_id text, p_organization_id uuid)
  returns table (user_id text, name text, email text, role text, joined_at timestamptz)
  language sql stable security definer
  set search_path = pg_catalog, pg_temp
as $$
  select m.user_id, u.name, u.email, m.role, m.created_at
  from ps_app.memberships m
  join ps_auth."user" u on u.id = m.user_id
  where m.organization_id = p_organization_id
    and exists (
      select 1
      from ps_app.memberships caller
      where caller.organization_id = p_organization_id and caller.user_id = p_user_id
    )
  order by m.created_at, m.id
$$;

-- preview_invitation(p_token_hash) -> one row while the invitation is valid (not expired, revoked or used), else none.
-- The email is masked: first character, three stars, then @ and the domain.
create function ps_identity.preview_invitation(p_token_hash bytea)
  returns table (organization_name text, role text, masked_email text, expires_at timestamptz)
  language sql stable security definer
  set search_path = pg_catalog, pg_temp
as $$
  select o.name,
         i.role,
         substr(i.invited_email, 1, 1) || '***' || substr(i.invited_email, strpos(i.invited_email, '@')),
         i.expires_at
  from ps_app.invitations i
  join ps_app.organizations o on o.id = i.organization_id
  where i.token_hash = p_token_hash
    and i.revoked_at is null
    and i.accepted_at is null
    and i.expires_at > now()
$$;

-- accept_invitation(p_token_hash, p_user_id) -> one row: status, organization_id, role.
-- It takes no email: the user's email is read here from ps_auth."user" by p_user_id and compared, lower-cased, with
-- the invited email. The invitation row is locked FOR UPDATE, so simultaneous calls run one after the other and the
-- later ones see the result of the first. The invitation is consumed only on 'accepted'.
-- Checks run in this order, so a caller whose email does not match learns nothing about the invitation's state:
--   not_found (unknown user id or unknown token hash), already_accepted (the same user retrying), email_mismatch,
--   used (accepted by someone else), revoked, expired, already_member, accepted.
-- organization_id and role are filled for 'accepted', 'already_accepted' and 'already_member', otherwise null.
create function ps_identity.accept_invitation(p_token_hash bytea, p_user_id text)
  returns table (status text, organization_id uuid, role text)
  language plpgsql volatile security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_email text;
  v_inv record;
  v_member_role text;
  v_membership_id uuid;
begin
  select lower(u.email) into v_email from ps_auth."user" u where u.id = p_user_id;
  if not found then
    return query select 'not_found'::text, null::uuid, null::text;
    return;
  end if;

  select i.id, i.organization_id, i.invited_email, i.role, i.expires_at, i.revoked_at, i.accepted_at,
         i.accepted_by_user_id
    into v_inv
    from ps_app.invitations i
    where i.token_hash = p_token_hash
    for update;
  if not found then
    return query select 'not_found'::text, null::uuid, null::text;
    return;
  end if;

  if v_inv.accepted_by_user_id is not distinct from p_user_id and v_inv.accepted_at is not null then
    return query select 'already_accepted'::text, v_inv.organization_id, v_inv.role;
    return;
  end if;
  if v_email <> v_inv.invited_email then
    return query select 'email_mismatch'::text, null::uuid, null::text;
    return;
  end if;
  if v_inv.accepted_at is not null then
    return query select 'used'::text, null::uuid, null::text;
    return;
  end if;
  if v_inv.revoked_at is not null then
    return query select 'revoked'::text, null::uuid, null::text;
    return;
  end if;
  if v_inv.expires_at <= now() then
    return query select 'expired'::text, null::uuid, null::text;
    return;
  end if;

  select m.role into v_member_role
    from ps_app.memberships m
    where m.organization_id = v_inv.organization_id and m.user_id = p_user_id;
  if found then
    return query select 'already_member'::text, v_inv.organization_id, v_member_role;
    return;
  end if;

  begin
    insert into ps_app.memberships (organization_id, user_id, role)
      values (v_inv.organization_id, p_user_id, v_inv.role)
      returning id into v_membership_id;
  exception
    when unique_violation then
      -- Another invitation to the same organisation was accepted by this user at the same moment.
      -- The inner block is rolled back, so nothing was consumed here.
      select m.role into v_member_role
        from ps_app.memberships m
        where m.organization_id = v_inv.organization_id and m.user_id = p_user_id;
      return query select 'already_member'::text, v_inv.organization_id, v_member_role;
      return;
  end;

  update ps_app.invitations
    set accepted_at = now(), accepted_by_user_id = p_user_id
    where id = v_inv.id;

  -- Audit rows hold identifiers and the role only, never an email or a name.
  insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, before, after)
    values (
      v_inv.organization_id, p_user_id, 'invitation.accepted', 'invitation', v_inv.id, null,
      jsonb_build_object(
        'invitation_id', v_inv.id,
        'membership_id', v_membership_id,
        'accepted_by_user_id', p_user_id,
        'role', v_inv.role
      )
    );
  insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, before, after)
    values (
      v_inv.organization_id, p_user_id, 'member.added', 'membership', v_membership_id, null,
      jsonb_build_object(
        'membership_id', v_membership_id,
        'user_id', p_user_id,
        'role', v_inv.role,
        'invitation_id', v_inv.id
      )
    );

  return query select 'accepted'::text, v_inv.organization_id, v_inv.role;
end
$$;

-- create_organization(p_user_id, p_name) -> the new organisation's id. Creates the organisation, the first Admin
-- membership and two audit rows. The user must exist. Executable by the migration role only (the bootstrap
-- script); the app role gets it only in local development, by tools/db-dev/local-grants.mjs.
create function ps_identity.create_organization(p_user_id text, p_name text)
  returns uuid
  language plpgsql volatile security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_name text := regexp_replace(p_name, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  v_org uuid;
  v_membership_id uuid;
begin
  if v_name is null or char_length(v_name) < 1 or char_length(v_name) > 200 then
    raise exception 'organization name must be 1 to 200 characters' using errcode = '22023';
  end if;
  if p_user_id is null or not exists (select 1 from ps_auth."user" u where u.id = p_user_id) then
    raise exception 'user not found' using errcode = 'P0002';
  end if;

  insert into ps_app.organizations (name, created_by_user_id)
    values (v_name, p_user_id)
    returning id into v_org;
  insert into ps_app.memberships (organization_id, user_id, role)
    values (v_org, p_user_id, 'admin')
    returning id into v_membership_id;

  insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, before, after)
    values (
      v_org, p_user_id, 'organization.created', 'organization', v_org, null,
      jsonb_build_object('organization_id', v_org, 'created_by_user_id', p_user_id)
    );
  insert into ps_app.audit_log (organization_id, actor_user_id, action, entity_type, entity_id, before, after)
    values (
      v_org, p_user_id, 'member.added', 'membership', v_membership_id, null,
      jsonb_build_object('membership_id', v_membership_id, 'user_id', p_user_id, 'role', 'admin')
    );

  return v_org;
end
$$;

-- Ownership: hand every function to the definer role, then take its CREATE right back.
alter function ps_identity.list_my_memberships(text) owner to {{definer_role}};
alter function ps_identity.get_membership(text, uuid) owner to {{definer_role}};
alter function ps_identity.list_org_members(text, uuid) owner to {{definer_role}};
alter function ps_identity.preview_invitation(bytea) owner to {{definer_role}};
alter function ps_identity.accept_invitation(bytea, text) owner to {{definer_role}};
alter function ps_identity.create_organization(text, text) owner to {{definer_role}};

revoke create on schema ps_identity from {{definer_role}};

-- Execute rights: nobody by default, then exactly the list in ADR 0024.
revoke all on function ps_identity.list_my_memberships(text) from public;
revoke all on function ps_identity.get_membership(text, uuid) from public;
revoke all on function ps_identity.list_org_members(text, uuid) from public;
revoke all on function ps_identity.preview_invitation(bytea) from public;
revoke all on function ps_identity.accept_invitation(bytea, text) from public;
revoke all on function ps_identity.create_organization(text, text) from public;

grant execute on function ps_identity.list_my_memberships(text) to {{app_role}};
grant execute on function ps_identity.get_membership(text, uuid) to {{app_role}};
grant execute on function ps_identity.list_org_members(text, uuid) to {{app_role}};
grant execute on function ps_identity.preview_invitation(bytea) to {{app_role}};
grant execute on function ps_identity.accept_invitation(bytea, text) to {{app_role}};

-- create_organization: the migration role only (the role running this migration, for the bootstrap script). Not the
-- app role.
grant execute on function ps_identity.create_organization(text, text) to current_user;
