# 0025 Identity API conventions and the grants that go with them

- Status: accepted (by the owner, 2026-12-30, after pull request B was merged as PR 4, c4eda9a; the one-transaction reset-use design in the first draft was replaced by the claim-first design below before acceptance)
- Date: 2026-12-30

## Context

Pull request B (P1-05 to P1-10) builds the first API on top of ADR 0004 (Better Auth, accepted with five conditions), ADR 0009 (RLS), ADR 0024 (identity tables and six functions, accepted) and the permission matrix (`docs/permission-matrix.md`). Several choices are not in those documents. They are written here before the code so that every task follows the same rules. Nothing here adds a `SECURITY DEFINER` function: ADR 0024 stays as accepted, and any new function is proposed in ADR 0024 first and waits for the owner.

## Decision

### Request pipeline for an organisation route

1. Check the session (cookie or bearer, through Better Auth). No session: 401.
2. Take the organisation id from the header `X-Organization-Id` only (never from the path, the query or the body). A missing or malformed header: 400.
3. Call `ps_identity.get_membership(user, organization)` on every request. No caching of membership or role anywhere. No row: 404 (the same answer as for an organisation that does not exist, so nothing leaks).
4. Check the permission with `can(role, action)` from `packages/domain`. A member without the permission: 403.
5. Run the work with `withOrg(organizationId, ...)`. The change and its audit row are written in the same transaction; if the audit insert fails the change is rolled back.

The actor and the organisation come from steps 1 to 3 and are carried in a request context object. A route handler never reads them from the body. The audit helper takes that context object, so a handler cannot pass another actor.

### Routes are declared, not just registered

Every route is declared through one helper with `auth: "public" | "session" | "org"` and, for `org` routes, the permission action. A test lists the routes that Express really registered and fails when one is missing from the declarations or when an `org` route has no permission. Better Auth's own routes are listed explicitly as public or session routes, and the Better Auth endpoints that are reachable over HTTP are compared with an allowlist in a test (anything not listed, such as changing the email, is disabled).

### Error shape and logging

- One error shape `{ "error": { "code": "...", "message": "...", "requestId": "..." } }`. Codes are stable strings. Messages never contain a token, a password, a cookie or a full email.
- The logger redacts tokens, cookies, `Authorization` and anything that looks like an email. Request bodies are never logged. Failed sign-ins are logged as an event with the request id and a reason, without email, password or token.
- Responses and pages that carry a token send `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

### Cookies, CSRF and proxies

- A request that changes data and authenticates with a cookie must carry an `Origin` header that is in the configured trusted origins; otherwise 403. Bearer requests are not affected. Better Auth's own `trustedOrigins` is set to the same explicit list.
- `trust proxy` is off unless configured (`TRUST_PROXY` hop count). Rate limits key on the address Express reports, so a forged `X-Forwarded-For` changes nothing while it is off.
- Rate limits are in memory (one API instance on the free tier). With several instances the limit would be per instance; this is a known limit.

### Sign-up

- `SIGNUP_MODE=open` (local development and tests) or `invitation` (hosted). The application refuses to start with `PS_ENV=production` and open sign-up, with an auth secret shorter than 32 bytes, or with an empty trusted-origins list.
- In `invitation` mode the Better Auth `databaseHooks.user.create.before` hook reads the invitation token from the header `x-invitation-token`, hashes it and calls `preview_invitation`. It only validates; `accept_invitation` consumes. The hook compares the masked email of the invitation with the masked email of the person signing up. The exact comparison happens in `accept_invitation` (`email_mismatch`). Limit: someone whose email has the same first character and domain as the invited one can create an account, but cannot join the organisation. A function that compares the full email inside the database would remove this; it is not added without the owner's yes.
- The bootstrap script (the owner runs it; it creates the first user and `create_organization`) calls the sign-up path in-process through a module-private marker that no header, body or query value can set. A test shows HTTP cannot reach it.

### Grants that these tasks need (new migrations only)

Migration 0003 gave the app role SELECT on the five tables and INSERT on `invitations` and `audit_log`. P1-07 to P1-09 need more. They are added by one migration per task, always with a row policy limited to the organisation of the transaction, and with column-level UPDATE so that `organization_id` and identity columns cannot be changed:

- P1-07 (migration 0006): `memberships`: UPDATE (`role`) and DELETE for the app role. The last-Admin guard locks the Admin rows of the organisation (`SELECT ... FOR UPDATE`) before it counts, in the same transaction as the change, so two Admins removing each other at the same time cannot both succeed.
- P1-07 also needed (same migration 0006, because removing or demoting an Admin revokes that person's pending invitations): `invitations`: UPDATE (`revoked_at`) for the app role (revoking; accepting stays in `accept_invitation`). Migration 0006 also changes the composite foreign key of `reset_links.membership_id` from ON DELETE RESTRICT to ON DELETE CASCADE, so removing a member with reset-link rows is possible; the history stays in the audit log and `member.removed` records how many open links the removal ended. P1-08 needed no migration.
- P1-09 (migration 0007): `reset_links`: INSERT and UPDATE (`used_at`, `cancelled_at`) for the app role, and a new column `token_hash bytea` (SHA-256 of the reset token, never the token). Without that column a link row could not be tied to its token, and a token of another person could be used with a link that passes the checks.

The tables, the policies and the six functions are unchanged. ADR 0024 said the last-Admin guard, invitation revocation and reset-link eligibility were planned as functions; they are done in the API with these grants instead, which keeps the list of `SECURITY DEFINER` functions at six.

### Reset links

An Admin creates a link for a member who belongs to no other organisation (checked with `list_my_memberships` for that member). The API calls `auth.api.requestPasswordReset` server-side (the public routes stay disabled), takes the token from the `sendResetPassword` callback in the same request, stores `sha256(token)` and the metadata, and returns the link once. The link is `<organisation id>.<link id>.<token>`. Using it: the API loads the link, compares the token hash, rechecks that the member is still in exactly this one organisation and that the link is unused, not cancelled and not expired, then fails closed in three steps. (1) Everything that must not burn the link is checked first, including the new password's rules and the single-organisation rule. (2) One transaction claims the link (`used_at`, one conditional UPDATE, so two simultaneous uses cannot both win) and writes the `reset_link.claimed` audit row, and COMMITS before Better Auth is called. (3) Then `auth.api.resetPassword` runs and a new transaction writes `reset_link.used`; if Better Auth fails, the link stays spent, a `reset_link.failed` row is written if possible (otherwise only the request id is logged), the person gets the generic failure and an Admin must create a new link. Nothing after the claim ever makes the link usable again. A `reset_link.failed` row only says that the call raised an error; it does not prove the password is unchanged. A `reset_link.claimed` row with no `reset_link.used` row means the outcome is unknown: the password may or may not have changed (for example the connection was lost after Better Auth committed). This replaces the earlier design of one transaction around Better Auth, which could roll back a claim after the password had changed. Removing or demoting an Admin cancels every open link that person created, in the same transaction, with `reset_link.cancelled` rows (reason `creator_lost_admin`); removing any member writes one `reset_link.cancelled` row (reason `member_removed`) for each of their open links before the cascade deletes the rows. Known limit: a link already claimed while Better Auth is running cannot be cancelled by removing its creator. On this public route the organisation comes from the token and the audit actor is the member whose password changed, read from the database row, not from the request: the one exception to "actor from the session". A weak password gives a 400 before the claim and does not consume the link. A refusal gives the same answer whether the person is in several organisations or the link is just invalid. When a person accepts an invitation into another organisation, the API cancels their open links in their other organisations. The recheck at use time is the guarantee; the cancellation is cleanup. Known limit: an Admin can use the link they just created for someone else.

## Consequences

- Every identity route has the same visible shape and the same tests for the four roles, a non-member and a signed-out caller.
- The app role gets more privileges than before (memberships role and delete, invitation revoke, reset-link writes). Each is limited by RLS to one organisation and by column grants; tests assert the exact grants.
- The sign-up check by masked email is weaker than an exact check until the owner decides on a database function.
- Rate limits are per instance until a shared store exists.
- Emails are not verified, so having an invitation link is the proof of being invited; `accept_invitation` compares the full email, the sign-up check compares the masked email.
- A sign-up with an existing email returns 422, which reveals that the email exists; only the rate limit holds that back (reported by the P1-06 builder).
- `already_accepted` never grants access by itself; the API re-checks the membership.
- With the owner's yes, a later ADR can replace the masked comparison with an exact database function.
