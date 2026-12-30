# Supabase proof (P0-12 hosted part and the pg-boss check for ADR 0008)

You run this yourself, in a normal Terminal window, not inside Claude Code. Claude never sees the hosted values. The proof prints no URL, password, host or project reference; you paste only its output.

What it proves:

1. The Postgres major version on Supabase matches the local twin (17; local is 17.12).
2. A custom role without BYPASSRLS logs in through the session pooler and the transaction pooler, is held back by row-level security, and keeps being held back when a connection is reused (ADR 0009).
3. The Data API roles `anon` and `authenticated` have no grants, and storage buckets are private.
4. pg-boss can send, receive and complete a job through each pooler mode. It must work through at least one (ADR 0008). Transaction mode may fail; that is reported, not a failure of the proof.

Sources (read 2026-12-30): Supabase "Connecting to your database" and "Connection management" pages (three connection types: direct on port 5432, shared pooler in session mode on port 5432, shared pooler in transaction mode on port 6543; the shared pooler does not support prepared statements in transaction mode; the free plan's direct connection is IPv6, the shared poolers are IPv4). pg-boss documentation at pgboss.io (version 12.43.0; the LISTEN/NOTIFY listener does not work through transaction pooling; we leave it off, which is its default).

## Steps

1. **Create the project.** In the Supabase dashboard create a project on the Free plan. Do not add a card and do not accept any paid add-on. Choose a database password and store it in your password manager. Menu names change; if a screen differs from what is written here, stop and tell Claude what you see.
2. **Turn off the Data API** for the project (the dashboard setting for the REST/Data API; the proof's grants check is the enforced test, the setting is defence in depth). Leave every storage bucket private.
3. **Copy the pooler connection strings.** In the dashboard open the project's Connect panel and copy the **Session pooler** string (port 5432) and the **Transaction pooler** string (port 6543). Do not use "Direct connection": on the Free plan it is IPv6 only and may not work from your network. Pooler user names look like `ROLE.PROJECT_REF`.
4. **Choose the app role password.** The proof creates a role called `partnersync_app`. Make a URL-safe password for it: run `openssl rand -hex 24` and keep the output.
5. **Close every Claude Code session first** (the main session and any agent session, in every Terminal window). Then create the secrets file outside the repository, in a Terminal where no agent is running. Do steps 5 to 9 only in that state: copy the output text in step 7, and paste it into a Claude Code session only after step 9 (a failed run is the exception: stop, keep the output, delete the file, then send it). In Terminal:
   - `mkdir -m 700 ~/partnersync-secrets`
   - Open a new file in a text editor, for example `nano ~/partnersync-secrets/supabase.env`, and write these lines, replacing the placeholders (no quotes, no spaces):
     - `SUPABASE_ADMIN_DATABASE_URL=` the **session pooler** string, with user `postgres.PROJECT_REF` and your database password
     - `SUPABASE_APP_DATABASE_URL_SESSION=` the same host on port 5432, user `partnersync_app.PROJECT_REF`, the app role password from step 4
     - `SUPABASE_APP_DATABASE_URL_TRANSACTION=` the same host on port 6543, user `partnersync_app.PROJECT_REF`, the same app role password
     - Optional, for the Data API check: `SUPABASE_URL=` the project URL and `SUPABASE_ANON_KEY=` the **publishable (anon)** key. Never the secret or service-role key.
   - Save, then `chmod 600 ~/partnersync-secrets/supabase.env`. The proof refuses a file readable by others or located inside the repository.
6. **Run the proof** (still in your own Terminal):
   - `cd ~/Developer/PartnerSync`
   - `source scripts/dev-env.sh`
   - `pnpm install --frozen-lockfile`
   - `node tools/rls-proof/run.mjs supabase --secrets-file ~/partnersync-secrets/supabase.env --cleanup`
7. **Read the output.** It must end with `ALL PASSED`. The lines starting `INFO` are not failures. Check that nothing in it looks like a URL, password or project reference; the proof redacts them, but you are the last check. Then paste the output to Claude.
8. **If anything FAILS, stop and send Claude the output.** The database choice may need to change (compare Neon); do not try to fix it by changing settings first.
9. **After a pass, delete the whole secrets file:** `rm ~/partnersync-secrets/supabase.env` (and the folder if it is empty). Do not keep a copy of the admin URL anywhere an agent can read. Keep the database password and the app-role password in your password manager; the app-role URLs can be rebuilt from them. Hosted values go into the Render and Vercel dashboards, entered by you, never into the repository, `.env` or a chat. Only then start a Claude Code session again.

If the run says the job was not delivered or `start` timed out through a pooler mode, that mode does not suit pg-boss. ADR 0008 can be accepted if at least one mode passes; tell Claude which one so the worker uses it.

## Results so far

- The owner's hosted run on commit 51b5796 passed: `ALL PASSED`, 31 checks. pg-boss 12.43.0 worked through both the session pooler and the transaction pooler, so ADR 0008 and ADR 0009 were accepted.
- On the transaction pooler, named prepared statements failed with "already exists". Supabase's "Connecting to your database" page (https://supabase.com/docs/guides/database/connecting-to-postgres, read 2026-12-30 by a web-fetch agent) says the shared pooler does not support prepared statements in transaction mode, so this is consistent with it. Do not use named prepared statements through it.
- Two earlier runs failed. The first stopped at the pg-boss step (two script bugs that show only with a non-superuser admin, fixed in 51b5796). A rerun stopped at the first session-pooler login with `password authentication failed for user "partnersync_app"`, right after the script re-set the role's password; a later run on the same commit passed. The cause is unconfirmed (a guess: the pooler held the old password hash for a moment; unverified). If a rerun fails at that first login, running it again is a reasonable first step (what worked once; not a verified remedy), and send the output to Claude if it fails again.
