# First push and branch protection (owner steps)

Sources: GitHub Docs pages read on 2026-12-29 by a research subagent. Anything marked **unverified** was not on those pages. Menu labels can change; if a label differs, stop and tell Claude what you see.

Why the order matters: the CI check names only become selectable after CI has run once (unverified: the docs do not say this, but it is how the required-checks picker is commonly described, so confirm in the picker). So: create the repo, push `main`, push the feature branch and open the PR, let CI run, then set protection.

## 0. Tools on your computer (once)

1. Install the GitHub command-line tool. The README lists Homebrew; the exact command is not in the pages read (unverified). The usual one is `brew install gh`. Check with `gh --version`.
2. Log in yourself, in your own terminal (type `! gh auth login` in the Claude prompt, or run it in Terminal): choose github.com, HTTPS, "Login with a web browser". The token goes into the macOS keychain, never into chat or the repo. Default scopes of the browser flow: not stated (the `--with-token` minimum is `repo`, `read:org`, `gist`).
3. Let git use that login for pushes: `gh auth setup-git` (page not read: unverified).

## 1. Create the repository (browser)

1. github.com, the "+" menu, "New repository".
2. Owner: your account. Name: `partnersync`. Visibility: Public.
3. Leave README, .gitignore and license **all unchecked** (GitHub says options chosen here cause conflicts when importing existing history).
4. "Create repository".

## 2. Push the initial main commit (you, once)

In Terminal, in the project folder:

1. `git remote add origin https://github.com/<your-username>/partnersync.git`
2. Check what will go: `git log main --stat` (one commit: `.gitignore`, `skills-lock.json`, the find-skills skill).
3. `git push -u origin main`

The repository's pre-push hook allows exactly this: creating `main` once, from the local `main` branch. It also checks that every commit uses your GitHub noreply address. No `--no-verify` is needed.

The agents cannot push to `main`; this is the only direct push.

## 3. Feature branch, PR and CI

Tell Claude "main is pushed". Claude runs the tester on the final commit; then the shipper pushes `feature/phase-0-foundation` and opens the pull request. CI runs four jobs: lint/types/unit/build, RLS proof, secret scan, dependency audit.

## 4. Protect main (you, after CI has run once)

Settings, then Branches, then "Add classic branch protection rule" (path from the docs), branch name pattern `main`:

- Require a pull request before merging
- Require status checks to pass before merging, and select the four checks: "lint, types, unit, build", "rls proof on local Postgres", "secret scan (full history)", "dependency audit"
- Do not allow bypassing the above settings (so your own token is blocked too; the agents use your login)
- Leave "Allow force pushes" and "Allow deletions" off (they are off by default)

Unverified: whether classic rules or rulesets are available to a personal Free account's public repository (the docs do not say). If the page offers them, fine. If not, stop and tell Claude: the fallback is a repository ruleset or moving the repo into a free organization (the docs say bypass lists exist only for organization repositories).

## 5. Prove it

Phase 0 is done only when both hold:

1. The PR's four checks are green on GitHub.
2. A direct push to `main` is rejected. Test with a throwaway commit on a local branch: `git push origin HEAD:main` must be refused by GitHub. Delete the throwaway afterwards.

## 6. Merge

You merge the pull request in the browser. Agents never merge.

## Notes

- GitHub disables scheduled workflows in public repositories after 60 days without repository activity (docs, verbatim). It matters for the scheduler in ADR 0019.
- Whether workflows on your own PR need approval: not stated. If the PR shows "Approve and run", approve it.
