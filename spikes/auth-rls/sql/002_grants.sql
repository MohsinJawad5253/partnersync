-- Hand-written, reviewed. Run by the migration role (spike_migrator), which owns ps_auth and its tables.
-- partnersync_auth gets only data access: no CREATE on the schema, no ownership, no DDL.
-- partnersync_app (the tenant role) gets nothing here, so every table and the schema stay denied to it.
revoke all on schema ps_auth from public;
revoke all on all tables in schema ps_auth from public;

grant usage on schema ps_auth to partnersync_auth;
grant select, insert, update, delete on all tables in schema ps_auth to partnersync_auth;

-- Tables the migration role adds later (for example after a Better Auth upgrade) get the same grants.
alter default privileges for role spike_migrator in schema ps_auth
  grant select, insert, update, delete on tables to partnersync_auth;
