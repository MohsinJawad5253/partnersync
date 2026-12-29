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
