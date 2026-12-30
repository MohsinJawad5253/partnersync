-- Tightens two grants of 0003 (ADR 0024). 0003 stays as applied; this file changes the result.
-- Runs as the migration role, which owns the tables.

-- 1. audit_log: the owner loses UPDATE, DELETE and TRUNCATE too ---------------------------------------------------
-- In 0003 the owner kept its implicit privileges and the triggers were the only barrier. Now an owner statement
-- fails at once with SQLSTATE 42501 (permission denied) instead of changing 0 rows under forced row security.
-- The two triggers stay as the second barrier: they still stop a superuser, and an owner who grants the privileges
-- back to itself. The revokes of 0003 for PUBLIC and the product roles are not repeated here.
revoke update, delete, truncate on ps_app.audit_log from current_user;

-- 2. invitations: the definer may only mark an invitation accepted ------------------------------------------------
-- accept_invitation sets accepted_at and accepted_by_user_id and nothing else. It also locks the row with
-- SELECT ... FOR UPDATE, which needs UPDATE on at least one column (the two below) plus SELECT.
revoke update on ps_app.invitations from {{definer_role}};
grant update (accepted_at, accepted_by_user_id) on ps_app.invitations to {{definer_role}};
