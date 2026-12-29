# First push, token and branch protection (owner steps)

Sources are GitHub's own documentation pages read on 2026-12-30. Anything marked **unverified** was not stated on the pages read. Menu labels can change; if a label differs, stop and tell Claude what you see. Never paste a token into chat or into any file in the repository.

Order matters: create the repository, push `main`, then the shipper pushes the feature branch and opens the pull request, CI runs once, then you protect `main` (the required-check picker is a search box, and the docs do not say whether a check must have run first, so run it first to be safe).

## 0. Tools on your computer (once)

1. Install the GitHub command-line tool: `brew install gh` (GitHub's macOS install page, "Recommended (Official)", Homebrew). Check with `gh --version`.

## 1. Create the repository (browser)

1. github.com, the "+" icon, "New repository".
2. Owner: your account. Name: `partnersync`. Visibility: Public.
3. Leave the README, `.gitignore` and license options **all unchecked** (GitHub says choosing them when importing an existing repository can cause a merge conflict).
4. "Create repository".

## 2. Push the initial main commit (you, once)

In Terminal, in the project folder:

1. `git remote add origin https://github.com/<your-username>/partnersync.git`
2. Check what will go: `git log main --stat` (one commit: `.gitignore`, `skills-lock.json`, the find-skills skill).
3. `git push -u origin main`

The repository's pre-push hook allows exactly this: creating `main` once, from the local `main` branch. It also checks that every commit uses your GitHub noreply address. No `--no-verify` is needed. You use your normal GitHub login for this push (browser or keychain prompt). GitHub documents that personal access tokens work only for HTTPS Git operations.

## 3. A fine-grained token for the shipper (limited to partnersync)

Path (GitHub docs): profile picture, Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token.

- **Resource owner:** your account. **Repository access:** "Only select repositories", then `partnersync` only.
- **Expiration:** short. The documented default is 30 days; keep it.
- **Repository permissions:**
  - Contents: Read and write (needed to push a branch; GitHub's own permissions example for pushing uses `contents=write`).
  - Pull requests: Read and write (to open the pull request; the page's summary lists the create endpoint under this permission, not confirmed verbatim).
  - Metadata: read-only (GitHub lists it as read-only; whether it is added for you is not stated).
  - **Administration: No access.** Everything else: No access.
  - **Workflows:** leave off at first. GitHub's own example "update code and open a pull request" includes `workflows=write` (with a note to remove it if you do not change workflow files), but the pages read do not say outright that pushing a changed `.github/workflows` file needs it. The first pull request adds `.github/workflows/ci.yml`, so expect the push to be rejected without it. **Unverified.** If it is rejected, add "Workflows: Read and write" for that one push, then generate a fresh token without it.
- **Where the token goes:** never in the repository, `.env` or chat. GitHub's CLI docs say to prefer the `GH_TOKEN` environment variable for fine-grained tokens. Start Claude Code from a terminal where you ran `read -s GH_TOKEN; export GH_TOKEN` (type or paste the token, press Return; nothing is echoed) and run `gh auth setup-git` once so git uses the CLI as its credential helper. Whether the credential helper accepts `GH_TOKEN` is **unverified**; if the push asks for a password or fails, push the feature branch yourself with your normal login and tell Claude.
- **Could this token merge a pull request? Yes.** GitHub's permissions table lists the merge endpoint under "Contents: write", and the token needs Contents write to push. With the protection in step 4 (no required approvals), a pull request whose CI is green can be merged by this token. Nothing on GitHub's side stops it. Only the guard (which blocks `gh pr merge` and API merges, but is not a security boundary), the repository limit and your own rule do. If you want GitHub to stop it, the options need a second person or account for approvals; not available here.

When you have no Claude work to do, `unset GH_TOKEN` or delete the token in the same Settings page. Do not add production or admin credentials (database admin URL, service-role keys) to the environment Claude Code runs in.

## 4. Protect main (you, after CI has run once)

Path (GitHub docs): repository, Settings, Branches (under "Code, planning, and automation"), "Add classic branch protection rule", branch name pattern `main`.

Tick:

- **Require a pull request before merging.** Do **not** require approvals (you cannot approve your own pull request). Whether PR-required works with zero required approvals is implied by "Require approvals" being optional, but not stated outright: **unverified**; if the page forces a number, tell Claude.
- **Require status checks to pass before merging**, and in the search box add the four CI checks: "lint, types, unit, build", "rls proof on local Postgres", "secret scan (full history)", "dependency audit". Optionally "Require branches to be up to date before merging".
- **Do not allow bypassing the above settings** (this applies the rules to administrators, including you).
- Leave **Allow force pushes** and **Allow deletions** unticked. GitHub's docs: by default protected branches block force pushes and cannot be deleted.

Availability: you wrote that GitHub's "About protected branches" page says this works for public repositories on GitHub Free. The text I could read of that page does not contain that sentence; its only Free-plan sentence is about restricting who can push in public repositories owned by a Free _organization_, and a page on rulesets says rulesets are for Team and Enterprise customers. So availability on a personal Free account is **unverified from the docs**. The test is simple: if "Add classic branch protection rule" is offered and saves, it is available. If not, tell Claude; the fallback is to move the repository into a free organization (GitHub says bypass lists exist only for organization repositories).

## 5. Phase 0 is done only when both are true

1. The pull request's four checks are green on GitHub.
2. A direct push to `main` is rejected by GitHub. Test with a throwaway commit on a local branch: `git push origin HEAD:main` must be refused (the local hook also refuses it; to test GitHub's rule use `git push --no-verify origin HEAD:main`, which only you may run). Delete the throwaway afterwards.

## 6. Merge

You merge the pull request in the browser. Agents never merge.

## After the Supabase proof

When `node tools/rls-proof/run.mjs supabase` has passed, **remove `SUPABASE_ADMIN_DATABASE_URL` from `.env`**. It holds the admin role. Claude Code cannot read `.env` (the guard refuses), but keep admin credentials off this computer unless you are running a migration yourself.

## Notes

- GitHub disables scheduled workflows in public repositories after 60 days without repository activity (docs, verbatim). It matters for ADR 0019.
- Whether workflows on your own pull request need approval: not stated. If the pull request shows "Approve and run", approve it.
