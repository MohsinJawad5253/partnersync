-- Member management for the app role (P1-07, ADR 0025). 0003 to 0005 stay as applied; this file adds to the result.
-- Runs as the migration role, which owns the tables. Every table has FORCE ROW LEVEL SECURITY, so the policies below
-- apply to every role. One policy per command and role, never FOR ALL. Each policy is limited to the organisation of
-- the transaction (app.org_id, set by withOrg); a missing or empty setting gives NULL, which matches nothing.

-- 1. memberships: change a role, remove a member -------------------------------------------------------------------
-- UPDATE is granted on the column role only, so organization_id, user_id, id and created_at cannot be changed by the
-- app role. SELECT ... FOR UPDATE (the last-Admin guard locks the Admin rows) needs UPDATE on at least one column
-- plus SELECT, and the UPDATE policy below must let the row through as well.
grant update (role) on ps_app.memberships to {{app_role}};
grant delete on ps_app.memberships to {{app_role}};

create policy memberships_app_update on ps_app.memberships for update to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
create policy memberships_app_delete on ps_app.memberships for delete to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- 2. invitations: revoke --------------------------------------------------------------------------------------------
-- UPDATE on revoked_at only (a revoked invitation is never un-revoked by the API, and expires_at, role, token_hash,
-- invited_email stay fixed). Accepting stays in ps_identity.accept_invitation. Needed now by P1-07: removing or
-- demoting an Admin revokes the pending invitations that person created.
grant update (revoked_at) on ps_app.invitations to {{app_role}};

create policy invitations_app_update on ps_app.invitations for update to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- 3. reset_links: removing a member cascades to their links ---------------------------------------------------------
-- 0003 made this foreign key ON DELETE RESTRICT, which would make removing any member who ever had a reset link
-- impossible. The history is kept in the audit log (the member.removed row counts the open links cancelled by the
-- removal), so the link rows follow the membership. Same name, same columns, only the delete action changes. The
-- cascade runs as the owner of the table and, like every foreign-key action, does not apply row policies.
alter table ps_app.reset_links drop constraint reset_links_membership_fk;
alter table ps_app.reset_links add constraint reset_links_membership_fk foreign key (organization_id, membership_id)
  references ps_app.memberships (organization_id, id) on delete cascade;
