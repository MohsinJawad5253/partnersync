# First push, token and branch protection (owner steps)

Decision (ADR 0023): the guard only catches accidents. What protects the repository is the order below: `main` is protected before any agent holds a GitHub token, and the token exists only in a separate session where only the shipper runs. Do the steps in order and do not start an agent session between a and d.

Sources are GitHub's and git's own documentation, read on 2026-12-30. Anything marked **unverified** was not confirmed on the pages read. Menu labels can change; if a label differs, stop and tell Claude what you see. Never paste a token into chat or into any file in the repository.

## 0. Tools on your computer (once)

1. `brew install gh` (GitHub's macOS install page, Homebrew). Check with `gh --version`. Do **not** run `gh auth login`: it stores a token in the macOS keychain.
2. Do the Supabase proof first (`docs/supabase-proof.md`). Its result decides whether the database choice stands, so it should come before the repository goes public. If it fails, stop and send Claude the output.

## a. Create the empty public repository and the token (browser, no agent running)

1. github.com, the "+" icon, "New repository". Owner: your account. Name: `partnersync`. Visibility: Public. Leave README, `.gitignore` and license **all unchecked**. "Create repository".
2. Create a fine-grained token (GitHub docs, "Managing your personal access tokens"): profile picture, Settings, Developer settings, Personal access tokens, Fine-grained tokens, **Generate new token**.
   - **Token name:** `partnersync-shipper`.
   - **Resource owner:** your account.
   - **Expiration:** 30 days (GitHub's default for a new token). Shorter is fine.
   - **Repository access:** "Only select repositories", then `partnersync` only.
   - **Permissions:** Contents: Read and write. Pull requests: Read and write. Metadata: Read-only. **Workflows: Read and write**, because the branch contains `.github/workflows/ci.yml` (GitHub's token page lists Workflows as the permission to edit workflow files; it does not say outright that a git push of a workflow file needs it, so this is a precaution; **unverified**). **Administration: No access.** Everything else: No access.
   - **Generate token**, then copy it into your password manager. GitHub shows it once.
3. **Could this token merge a pull request? Yes.** GitHub's permissions table lists the merge endpoint under Contents: write, and the token needs Contents write to push. Once CI is green and the rule has no required approvals, the token could merge. Nothing on GitHub stops it. Only the guard (which is not a boundary) and your own rule do. This is why the token lives only in the shipper's session (step d) and why you read and merge in the browser (step f). The Workflows permission also lets that session change workflow files on a feature branch; the pull request banner (below) shows when it does.

## b. Push `main` once, from your own terminal, with the token and without saving a login

No agent is running. Your Mac's git has the keychain helper turned on for every command (`osxkeychain` is set in the system git config, `/usr/local/etc/gitconfig`), so a plain push would save whatever you type, or use a broader GitHub login already saved there. The next commands switch the helper off for one command.

1. In Terminal: `cd ~/Developer/PartnerSync`
2. Check what will go, one commit: `git log main --stat` (`.gitignore`, `skills-lock.json`, the find-skills skill).
3. `git remote add origin https://github.com/YOUR-USERNAME/partnersync.git` (no token in the URL).
4. Confirm the helper list is empty for that command: `git -c credential.helper= config --get-all credential.helper` should print one empty line. (gitcredentials documents that an empty `credential.helper` resets the list; running it as `git -c` is **unverified** on this machine, hence this check.)
5. `git -c credential.helper= push -u origin main`. Git asks on the terminal for **Username**: your GitHub username. **Password**: paste the token (GitHub docs: "you can enter it instead of your password"). Nothing is saved.
6. The repository's pre-push hook allows exactly this one push: creating `main` from the local `main`. No `--no-verify` is needed.

## c. Protect `main` immediately, before any agent has a token

Path (GitHub docs): repository, Settings, Branches (under "Code, planning, and automation"), **Add classic branch protection rule**, branch name pattern `main`.

- **Require a pull request before merging** (the docs call it "Require pull request reviews before merging" in one place). Do **not** require approvals: you cannot approve your own pull request. Whether the page allows zero approvals is implied by "Require approvals" being optional but not stated outright (**unverified**); if the page forces a number, stop and tell Claude.
- Do **not** tick "Require status checks" yet: the check names can only be chosen after CI has run once (step e).
- **Do not allow bypassing the above settings** (GitHub: it applies the restrictions to administrators, so it applies to you).
- Leave **Allow force pushes** and **Allow deletions** unticked. GitHub's docs: by default protected branches block force pushes and cannot be deleted.
- Save.

Availability on a free personal account: GitHub's "About protected branches" page is the source you named: "Protected branches are available in public repositories with GitHub Free and GitHub Free for organizations." I read that page twice on 2026-12-30 and did not find that sentence (the closest sentence is about branch restrictions in repositories owned by a Free organization), so I cannot confirm it. Saving the rule is the test: if "Add classic branch protection rule" saves, it is available. If not, tell Claude. The fallback is a free organization (GitHub says bypass lists exist only for organization repositories).

## d. Start a separate Claude Code session for the shipper, with the token set only there

1. Open a **new** Terminal window or tab (not the one you use for the builder and tester).
2. `cd ~/Developer/PartnerSync`
3. `read -s GH_TOKEN` then paste the token and press Return (nothing is shown), then `export GH_TOKEN`.
4. `gh auth setup-git` (GitHub's CLI makes itself git's credential helper; the CLI docs say to prefer `GH_TOKEN` for a fine-grained token. Whether the helper uses `GH_TOKEN` is **unverified**.)
5. Start `claude` in that window. Ask only: "Run the shipper agent for branch feature/phase-0-foundation." Do not use that session for anything else. The builder and tester never run in a session that has the token.
6. The shipper checks that the tester evidence matches HEAD, pushes the feature branch, and opens the pull request. If the pull request touches `.claude/`, `.githooks/`, `.github/` or `CLAUDE.md`, its description starts with `PROTECTED FILES CHANGED:` and a list. This pull request will, because it adds all of them. Read those files in the "Files changed" tab before merging.
7. If the push asks for a password or fails with a permission error: close that session, and push the branch yourself as in step b, `git -c credential.helper= push -u origin feature/phase-0-foundation`, then start the shipper session again so it only opens the pull request.
8. When done: close the window (the variable disappears with it) and delete the token under Settings, Developer settings, or let it expire. `gh auth setup-git` is likely to have added credential helper lines for github.com to your global git config (unverified which keys). List them with `git config --global --get-regexp credential` and remove each line that mentions `gh` with `git config --global --unset-all KEY`, so later git commands go back to asking.

## e. After CI's first run, require the four checks

CI runs on the pull request (it triggers on `pull_request` and on pushes to `main`). If the pull request shows "Approve and run", approve it (whether a first run needs approval is not stated).

When the four jobs have run, go back to the rule: Settings, Branches, edit the `main` rule, tick **Require status checks to pass before merging**, and in the search box add: `lint, types, unit, build`, `rls proof on local Postgres`, `secret scan (full history)`, `dependency audit`. Optionally "Require branches to be up to date before merging". Whether the search box lists only checks that ran recently is not stated; since they just ran, it should find them. Save.

## f. Prove the rule, then merge

1. Confirm a direct push to `main` is rejected, using a harmless test commit, in your own terminal:
   - `git switch -c test-direct-push`
   - `git commit --allow-empty -m "test: direct push to main must be rejected"`
   - `git -c credential.helper= push --no-verify origin HEAD:main` (the local hook would refuse it first, so the local check is skipped to test GitHub's rule; only you run this). Paste the token again at the prompt. **GitHub must reject it.** The exact wording of the rejection is not documented on the pages I read (**unverified**). If it is accepted, the protection is not working: tell Claude at once.
   - `git switch feature/phase-0-foundation` and `git branch -D test-direct-push`
2. Review the pull request in the browser (start with the `PROTECTED FILES CHANGED` files), check the four checks are green, and merge it yourself. Agents never merge.

Phase 0 is done only when the four checks are green on GitHub **and** the direct push in step f.1 was rejected.

## After the Supabase proof

Delete the `SUPABASE_ADMIN_DATABASE_URL` line from your secrets file outside the repository (`docs/supabase-proof.md`, step 9). Hosted values go into the Render and Vercel dashboards, entered by you. They never go into the repository, `.env` or a chat.

## Notes

- GitHub disables scheduled workflows in public repositories after 60 days without repository activity (docs, verbatim). It matters for ADR 0019.
- The local pre-push hook and the tester evidence file are workflow aids. CI on GitHub is the deciding check.
