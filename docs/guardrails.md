# Guardrails

The agent hook (`.claude/hooks/guard.py`) and the git pre-push hook (`.githooks/pre-push`) are **guardrails, not a security boundary**. They stop mistakes and obvious attempts by the agents. They do not stop a determined actor.

**The real controls are protected `main` on GitHub, required CI checks, and the owner doing every merge** (ADR 0017). Local hooks can be edited, skipped or removed, and the guard cannot read what a script file or an interpreter will do.

## What the guard does

- Reads each tool call before it runs. Subagents are told apart by `agent_type` (builder, tester, shipper). A call with no `agent_type` is the main session.
- Parses shell commands with a small shell-aware parser: quotes, escapes, heredocs, here-strings, `$(...)`, backticks, `;`, `&&`, `||`, pipes and newlines. It looks through `bash -c`, `sh -c`, `eval`, heredocs and here-strings fed to a shell, and prefixes such as `env`, `command`, `nohup`, `timeout`, `xargs`, variable assignments and absolute paths.
- Treats words inside quoted text as data, so a commit message that mentions a forbidden flag still works.
- **When the parser is unsure, it blocks** and asks for a simpler command. Examples: an unterminated quote, a command name or git subcommand that comes from a variable, an unknown git subcommand (it could be an alias), code piped into a shell or interpreter, nesting deeper than 6 levels.
- Pushes: only the shipper pushes, and only `git push [-u] origin <plain-branch-name>` with a tester PASS for the exact HEAD. No `-C`, `-c`, `--git-dir`, no flags other than `-u`, `-q`, `-v`, no refspecs (`HEAD:main`, `a:b`, `+branch`), nothing that names main or master.
- Merges, deploys, cloud CLIs, package publishing, skill installs, `.env` reads, hook bypass and edits to guardrail files are blocked for agents. The main session is held to the same push, merge, deploy and `.env` rules.
- **MCP tools** (`mcp__<server>__<tool>`) pass through the same hook. Read-style tools (get, list, search, docs, describe, snapshot) are allowed. Anything that looks like a write, push, merge, deploy, migration or SQL execution is blocked. A tool the guard cannot classify is blocked. The shipper uses no MCP tools. Local browser automation (`playwright`) is allowed because it acts on the local dev app only.

## What the guard cannot do

- Read inside a script file, a package script, a Makefile or an interpreter program. A builder could write a script that pushes and run it. The guard scans inline interpreter code (`python3 -c`, heredocs) for obvious push and deploy words, but that is a best-effort check.
- Stop someone with a normal terminal. It only sees tool calls made through Claude Code.
- Replace review. That is the job of protected main, CI and the owner.

## Tests

`bash .claude/hooks/test-blocks.sh` runs more than 250 cases. The bypass cases run for each of builder, tester, shipper and the main session: `bash -c`, `sh -c`, `eval`, heredoc into a shell, quoted flags and branch names, `HEAD:main`, `+refspec`, `git -C`, `git -c`, `env` and `command` prefixes, chaining, substitution, variables, and unparseable input. It also checks that harmless text passes and that MCP write actions are blocked. Add a case whenever a bypass is found.

## Findings from the independent tester run (2026-12-30) and what changed

The tester agent probed the guard with about 250 invented commands and found bypasses. Fixed and now tested:

- Process substitution into a shell (`bash <(...)`, `source <(...)`), wrappers (`pnpm exec`, `pnpm dlx`, `npx`, `find -exec`, `git submodule foreach`, `git bisect run`, `busybox`), `$'...'` quoting, globs in the command name (`g* push`), the abbreviated flag `--no-v`, `git rebase --exec`, `git filter-branch`, git options that run a program (`--upload-pack`).
- A path bug: `./.claude/...` and `.claude/...` were not recognised as protected, so shell redirects and file commands could change the guard, hooks, agent files, skills, MCP config and evidence. Paths are now normalised first. Agents can no longer change those files with `cp`, `mv`, `rm`, `ed`, `ex`, `chmod`, `ln`, `dd`, `tee`, `touch`, `sed -i`, `perl -pi`, `awk -i`, `git rm` and the like. The tester can change only test files, evidence and scratch folders.
- `.env`: the hook now also runs for the Read, Grep and Glob tools (the matcher was missing them), and globs such as `.e*` or `.en?` count as `.env`. Per Claude Code's docs, matchers are unanchored regular expressions and `mcp__.*` matches all MCP tools; the hook also covers them now. Whether Grep and Glob skip ignored files when given a whole folder is unverified; do not rely on it.
- `env`, `printenv`, `export -p`, `echo $...TOKEN...`, `curl` with POST or uploads, and any `curl` to the GitHub API are blocked.

Still documented limits (not fixed, by design): the contents of script files and package scripts (`bash script.sh`, `make`, `pnpm run`), inline interpreter code built from pieces, `awk` programs that call `system()`, and anything that happens outside Claude Code tool calls. The shipper has no editing tools and a whitelist of commands. The main session can still run `git filter-repo` (used once to fix commit identities).

### Second tester run: fixed in the same way

- File names on macOS are case-insensitive, so `.CLAUDE`, `.GitHooks` and `.ENV` reached the protected files. Paths and command names are now compared in lower case. `.git/` (config and hooks) and shell start-up files are protected, and `~` and `$HOME` are expanded before checking.
- `bash < <(...)`, a shell reading from a file descriptor, `function name { ...; }`, wrapper options (`time -p`, `timeout -k 1 5`, `caffeinate -t`; anything the parser cannot read now blocks), `npx -c`, `npm exec -c`, `yarn run git ...`, `xargs git` with the subcommand on stdin, and programs that run other programs or open remote shells (`arch`, `script`, `tmux`, `screen`, `launchctl`, `nc`, `sftp`, `expect`, debuggers) are blocked.
- Any command that names an env file, a brace or glob that can expand to one, or a credential folder (`.ssh`, `.aws`, `.config/gh`, `.npmrc`) is blocked, except `ls`, `test`, `stat`, `echo` and read-only git status commands. `grep -r` over the whole folder and `rg` options that search ignored files are blocked. Printing the environment (`declare -x`, `compgen -e`, `ps eww`, variables whose names look like secrets or URLs) is blocked.
- Agents cannot change git identity (`git config user.*`, `--author`, `--reset-author`, `GIT_AUTHOR_*`). The pre-push hook also refuses any commit whose author or committer is not a GitHub noreply address, and allows creating `main` only once, from the local `main` branch, so the owner's first push of `main` needs no `--no-verify`.
- The tester may not use `commit -a`, `--write`, `--fix`, or package-manager changes in the real repository. In a throwaway folder under the system temp directory it may do anything, because that folder is deleted afterwards. `GUARD_NO_SCRATCH=1` turns this exception off; the tests do that.

### Documented limits that remain (decision for the owner)

A pattern-based guard has a long tail. These are known and accepted unless the owner asks for a stricter design:

- Script files, package scripts and Makefiles; interpreter code built from pieces; `awk` programs that call `system()`.
- Any other program that can run commands in a way not listed above. The list of wrappers and runners grows with each test run; it will never be complete.
- Tester writes through formatters or compilers outside the listed flags (for example `tsc --outDir`).
- Aliases across separate Bash calls do not exist; `alias` is blocked anyway.

A stricter design is possible: an allow-list for the builder and tester (only named commands such as `pnpm`, `git add/commit/status/diff/log`, `node`, `docker compose ps`), so unknown commands are refused. It would block more legitimate work. The decision that matters is the same as before: protected `main`, required CI and the owner's merge are the control that does not depend on this file.

## Final round (2026-12-30) and the accepted gaps

The owner approved one last round and set the rule for P0-14 (ADR 0023): the listed cases are blocked, the known limits are documented, and the guard is **not a security boundary**.

Fixed in this round, each with a regression test in `test-blocks.sh`:

- `MultiEdit` is handled like `Edit`, the hook now runs for every tool (matcher `.*`), and an unknown tool that carries file paths is refused for agents.
- Paths are resolved to real paths before any decision (symlinks, `..`, `~`, `$HOME`), measured from the enclosing git checkout, and a glob in a directory name (`.claude/hoo*/x`, `.cl*`) is expanded against the real folder contents. Builders may not create links.
- `git log/show/diff --output=`, `git archive -o`, `git format-patch -o`, `git am`, and `git worktree add` into a protected folder are refused.
- `docker run` (and any docker or podman command) with a writable bind mount that exposes the repository, its guard files, `.git`, the home folder or key folders is refused, as are `--privileged`, `--pid=host`, `--cap-add`, `--device`. Read-only mounts (`:ro`) are fine.
- macOS keychain commands (`security`, `dscl`) and interpreter code that mentions the keychain are refused.
- Protected folders win over test-folder names: the tester cannot write `.claude/skills/tests/SKILL.md` or `.github/workflows/x.test.js`. Only `.claude/evidence/` is open to the tester.
- Commands that are not plainly read-only and name a protected path (`awk` programs, `wget -O`, `curl -o`) are refused for the builder and tester.
- `csh`, `tcsh`, `xcrun`, `vim`/`nvim`/`emacs` (shell escapes), `xargs git` with a here-string, and `expo publish` are refused.

### Accepted gaps (not fixed)

Each gap lists its impact and which control that does not depend on this file covers it. "Owner review" means the owner reads the pull request diff before merging; any change under `.claude/`, `.githooks/`, `.github/` or `.mcp.json` deserves a close look.

| Gap                                                                                                                                                                                                       | Impact                                                                                                       | Real control that covers it                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents of script files, package scripts, Makefiles, compose files and CI workflow files are not analysed. A builder can write a script and run it.                                                      | It could push, delete files or change guard files on the owner's computer.                                   | The push of any branch needs the shipper and a tester PASS (local hook, bypassable). `main` is protected on GitHub, so nothing reaches `main` without a pull request, passing CI and the owner's merge. Owner review of the diff catches a changed guard. |
| Inline interpreter code built from pieces, `awk` programs that call `system()`, and any unlisted program that runs other programs.                                                                        | Same as above.                                                                                               | Same as above.                                                                                                                                                                                                                                            |
| The tester may write anywhere inside a throwaway folder under the system temp directory, and may format files with tools outside the blocked flags (for example `tsc --outDir`).                          | The tester could alter the copy it tests, so a PASS could be wrong.                                          | The PASS names an exact commit that CI also builds and tests; owner review.                                                                                                                                                                               |
| `docker exec`, `docker inspect`, `docker compose config` print container settings; compose files can mount anything.                                                                                      | Prints the dev-only database password. No production credentials exist on this computer.                     | Credentials limits below (no admin or production secrets in the agents' environment).                                                                                                                                                                     |
| The main session can edit the guard, run `git filter-repo`, create bundles. This is by design: the owner works through it.                                                                                | Not an agent bypass.                                                                                         | Owner is the main session's user.                                                                                                                                                                                                                         |
| The hook only sees Claude Code tool calls. A terminal, an editor or another program is not covered.                                                                                                       | None for agent work.                                                                                         | Not applicable.                                                                                                                                                                                                                                           |
| A glob is expanded when the hook runs; a file created between the check and the run is not seen. A brace expansion is only checked for env files.                                                         | Narrow race.                                                                                                 | Protected `main`; owner review.                                                                                                                                                                                                                           |
| The tester's evidence file is a local file that a builder could not write through the guard. Anything that bypasses the guard can forge it.                                                               | A forged PASS lets the local hook allow a push of a feature branch. It cannot reach `main`.                  | Required CI checks on the pull request; owner merge.                                                                                                                                                                                                      |
| Unverified: whether `MultiEdit` exists in this Claude Code version, whether the hook matcher `.*` fires for every tool at runtime, and whether Grep and Glob skip ignored files in a whole-folder search. | The guard handles `MultiEdit` and unknown tools if the hook fires; if it did not fire, those paths are open. | Same controls as above.                                                                                                                                                                                                                                   |
| The shipper's token (see `docs/first-push.md`) can push any branch name except `main`, and could merge a pull request once CI is green.                                                                   | A bad branch or an early merge.                                                                              | The guard blocks `gh pr merge` and API merges, but it is not a boundary. Token limited to one repository; protection requires CI. Merging stays the owner's habit and the owner's click.                                                                  |

An allow-list for the builder and tester (only named commands) would remove the whack-a-mole but block more legitimate work. It is not part of this decision.
