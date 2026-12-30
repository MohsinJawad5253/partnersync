-- Better Auth tables (ADR 0004, ADR 0024). Global credential tables, not tenant tables: they are listed in
-- packages/db/rls-allowlist.json and reachable only by the auth role.
--
-- Source: the output of the Better Auth CLI 1.7.32 `generate` from the identity spike (spikes/auth-rls/sql/
-- 001_better_auth.generated.sql), copied unchanged below. It is to be regenerated for the final configuration
-- and compared in P1-06; if it differs, a new migration follows (this one is never edited once applied).
-- Runs as the migration role, which therefore owns the tables.

create schema if not exists "ps_auth";

create table "ps_auth"."user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "ps_auth"."session" ("id" text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references "ps_auth"."user" ("id") on delete cascade);

create table "ps_auth"."account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "ps_auth"."user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

create table "ps_auth"."verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create index "session_userId_idx" on "ps_auth"."session" ("userId");

create index "account_userId_idx" on "ps_auth"."account" ("userId");

create index "verification_identifier_idx" on "ps_auth"."verification" ("identifier");

-- Grants (hand-written, reviewed).
-- The tables belong to the migration role. Nothing is granted to PUBLIC or to the app role.
revoke all on all tables in schema ps_auth from public;

-- Better Auth, running as the auth role, reads and writes these four tables and does no DDL.
grant select, insert, update, delete on ps_auth."user", ps_auth.session, ps_auth.account, ps_auth.verification
  to {{auth_role}};

-- The definer role (owner of the narrow functions, ADR 0024) may read three columns of the user table and
-- nothing else in ps_auth. It has no table-level privilege on any ps_auth table.
grant select (id, email, name) on ps_auth."user" to {{definer_role}};
