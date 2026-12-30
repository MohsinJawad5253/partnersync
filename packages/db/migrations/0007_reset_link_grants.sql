-- Admin reset links for the app role (P1-09, ADR 0025 "Reset links"). 0003 to 0006 stay as applied; this file adds to
-- the result. Runs as the migration role, which owns the tables. reset_links has FORCE ROW LEVEL SECURITY, so the
-- policies below apply to every role. One policy per command and role, never FOR ALL. Each policy is limited to the
-- organisation of the transaction (app.org_id, set by withOrg); a missing or empty setting gives NULL, which matches
-- nothing. No function is added and nothing is made SECURITY DEFINER.

-- 1. token_hash ------------------------------------------------------------------------------------------------------
-- The SHA-256 (32 bytes) of the secret part of the link. The secret itself is never stored: it is returned once, in the
-- response that creates the link. The table is empty in every database that has run 0003 to 0006, because until now no
-- code could write a row (the app role had no INSERT on reset_links), so NOT NULL needs no default and no backfill. Only
-- test fixtures that insert rows as the superuser are affected, and they supply a hash.
alter table ps_app.reset_links
  add column token_hash bytea not null,
  add constraint reset_links_token_hash_check check (octet_length(token_hash) = 32),
  add constraint reset_links_token_hash_key unique (token_hash);

-- 2. app role: create a link, and mark it used or cancelled -----------------------------------------------------------
-- INSERT creates a link. UPDATE is granted on the two columns used_at and cancelled_at only, so organization_id,
-- membership_id, created_by_user_id, created_at, expires_at and token_hash cannot be changed by the app role. The row
-- policies keep every write inside the organisation of the transaction. There is no DELETE: a link row is removed only by
-- the cascade of 0006 when the membership is removed (history stays in the audit log).
grant insert on ps_app.reset_links to {{app_role}};
grant update (used_at, cancelled_at) on ps_app.reset_links to {{app_role}};

create policy reset_links_app_insert on ps_app.reset_links for insert to {{app_role}}
  with check (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
create policy reset_links_app_update on ps_app.reset_links for update to {{app_role}}
  using (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  with check (organization_id = NULLIF(current_setting('app.org_id', true), '')::uuid);
