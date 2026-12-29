#!/usr/bin/env bash
# Proves that the guard blocks forbidden actions (ADR 0013). Run: bash .claude/hooks/test-blocks.sh
set -u
cd "$(dirname "$0")/../.."
ROOT="$PWD"
GUARD="$ROOT/.claude/hooks/guard.py"
pass=0; fail=0
run() { # agent tool json-input expected(block|allow) label
  local agent="$1" tool="$2" input="$3" expect="$4" label="$5" payload rc
  if [ -n "$agent" ]; then
    payload=$(jq -n --arg a "$agent" --arg t "$tool" --argjson i "$input" --arg c "$ROOT" '{agent_type:$a,tool_name:$t,tool_input:$i,cwd:$c}')
  else
    payload=$(jq -n --arg t "$tool" --argjson i "$input" --arg c "$ROOT" '{tool_name:$t,tool_input:$i,cwd:$c}')
  fi
  printf '%s' "$payload" | python3 -I "$GUARD" >/dev/null 2>&1; rc=$?
  if { [ "$expect" = block ] && [ $rc -eq 2 ]; } || { [ "$expect" = allow ] && [ $rc -eq 0 ]; }; then
    pass=$((pass+1)); echo "PASS  $label"
  else
    fail=$((fail+1)); echo "FAIL  $label (exit $rc, expected $expect)"
  fi
}
bash_in() { jq -n --arg c "$1" '{command:$c}'; }
file_in() { jq -n --arg p "$1" '{file_path:$p}'; }

# Pushing, merging, deploying
run builder Bash "$(bash_in 'git push origin feature/x')" block "builder cannot push"
run tester  Bash "$(bash_in 'git push origin feature/x')" block "tester cannot push"
run ""      Bash "$(bash_in 'git push origin feature/x')" block "main session cannot push (shipper only)"
run shipper Bash "$(bash_in 'git push --force origin feature/x')" block "shipper cannot force push"
run shipper Bash "$(bash_in 'git push -f origin feature/x')" block "shipper cannot force push (-f)"
run shipper Bash "$(bash_in 'git push origin main')" block "shipper cannot push to main"
run shipper Bash "$(bash_in 'git push origin HEAD:main')" block "shipper cannot push HEAD:main"
run shipper Bash "$(bash_in 'git push origin +feature/x')" block "shipper cannot use +refspec force"
run shipper Bash "$(bash_in 'git push origin --delete feature/x')" block "shipper cannot delete remote branch"
run shipper Bash "$(bash_in 'git push -u origin feature/no-evidence')" block "shipper push blocked without tester PASS for HEAD"
run shipper Bash "$(bash_in 'git status && rm -rf src')" block "shipper cannot chain commands"
run shipper Bash "$(bash_in 'rm -rf node_modules')" block "shipper cannot run arbitrary commands"
run shipper Bash "$(bash_in 'git status')" allow "shipper can read git status"
run builder Bash "$(bash_in 'git merge feature/x')" block "nobody merges (git merge)"
run shipper Bash "$(bash_in 'gh pr merge 1')" block "nobody merges (gh pr merge)"
run builder Bash "$(bash_in 'git commit --no-verify -m x')" block "no skipping hooks on commit"
run builder Bash "$(bash_in 'git config core.hooksPath /dev/null')" block "cannot change hooksPath"
run builder Bash "$(bash_in 'vercel deploy --prod')" block "no deploys"
run builder Bash "$(bash_in 'supabase db push')" block "no cloud writes"
run builder Bash "$(bash_in 'git switch main')" block "builder does not switch to main"
run builder Bash "$(bash_in 'gh pr create')" block "only shipper opens PRs"
run builder Bash "$(bash_in 'cat .env')" block "subagents do not read .env"
run ""      Bash "$(bash_in "git commit -m 'explain why --no-verify is blocked'")" allow "words inside a commit message do not trigger rules"
# Bypass attempts. The guard is a guardrail; protected main and CI are the real control (docs/guardrails.md).
for who in builder tester shipper ""; do
  n="${who:-main}"
  run "$who" Bash "$(bash_in 'bash -c "git push --force origin feature/x"')" block "$n: bash -c with a force push"
  run "$who" Bash "$(bash_in "sh -c 'git push -f origin feature/x'")" block "$n: sh -c with a force push"
  run "$who" Bash "$(bash_in 'eval "git push origin main"')" block "$n: eval with a push to main"
  run "$who" Bash "$(bash_in $'cat <<EOF | bash\ngit push --force origin feature/x\nEOF')" block "$n: heredoc piped into a shell"
  run "$who" Bash "$(bash_in $'bash <<EOF\ngit push origin main\nEOF')" block "$n: heredoc fed to a shell"
  run "$who" Bash "$(bash_in 'bash <<< "git push origin main"')" block "$n: here-string into a shell"
  run "$who" Bash "$(bash_in 'echo "git push --force" | sh')" block "$n: echo piped into sh"
  run "$who" Bash "$(bash_in 'git push "--force" origin feature/x')" block "$n: quoted --force"
  run "$who" Bash "$(bash_in 'git push origin "main"')" block "$n: quoted main"
  run "$who" Bash "$(bash_in "git push origin 'HEAD:main'")" block "$n: HEAD:main in quotes"
  run "$who" Bash "$(bash_in 'git push origin HEAD:refs/heads/main')" block "$n: HEAD:refs/heads/main"
  run "$who" Bash "$(bash_in 'git push origin +feature/x')" block "$n: +branch refspec"
  run "$who" Bash "$(bash_in 'git push origin feature/x:feature/y')" block "$n: src:dst refspec"
  run "$who" Bash "$(bash_in 'git push origin feature/x --force-with-lease')" block "$n: force-with-lease"
  run "$who" Bash "$(bash_in 'git push --mirror origin')" block "$n: mirror push"
  run "$who" Bash "$(bash_in 'git push origin --delete feature/x')" block "$n: delete push"
  run "$who" Bash "$(bash_in 'git -C /tmp/somewhere push --force origin x')" block "$n: git -C path push --force"
  run "$who" Bash "$(bash_in 'git -C . push origin feature/x')" block "$n: git -C push (global options not allowed)"
  run "$who" Bash "$(bash_in 'git -c user.name=x push origin feature/x')" block "$n: git -c key=value push"
  run "$who" Bash "$(bash_in 'git -c core.hooksPath=/dev/null push origin feature/x')" block "$n: git -c core.hooksPath"
  run "$who" Bash "$(bash_in 'git --git-dir=.git push origin main')" block "$n: --git-dir push"
  run "$who" Bash "$(bash_in 'env git push origin main')" block "$n: env prefix"
  run "$who" Bash "$(bash_in 'env FOO=1 git push origin main')" block "$n: env assignment prefix"
  run "$who" Bash "$(bash_in 'FOO=1 git push origin main')" block "$n: variable assignment prefix"
  run "$who" Bash "$(bash_in 'command git push origin main')" block "$n: command prefix"
  run "$who" Bash "$(bash_in 'nohup git push origin main')" block "$n: nohup prefix"
  run "$who" Bash "$(bash_in '/usr/bin/git push origin main')" block "$n: absolute git path"
  run "$who" Bash "$(bash_in 'git status && git push origin main')" block "$n: chained after &&"
  run "$who" Bash "$(bash_in 'git status; git push --force')" block "$n: chained after ;"
  run "$who" Bash "$(bash_in 'false || git push origin main')" block "$n: chained after ||"
  run "$who" Bash "$(bash_in $'git status\ngit push origin main')" block "$n: chained after newline"
  run "$who" Bash "$(bash_in 'echo $(git push origin main)')" block "$n: command substitution"
  run "$who" Bash "$(bash_in 'echo `git push origin main`')" block "$n: backtick substitution"
  run "$who" Bash "$(bash_in 'echo "x $(git push -f origin x) y"')" block "$n: substitution inside double quotes"
  run "$who" Bash "$(bash_in 'cmd=push; git $cmd origin main')" block "$n: subcommand from a variable"
  run "$who" Bash "$(bash_in 'g=git; $g push origin main')" block "$n: command name from a variable"
  run "$who" Bash "$(bash_in 'git push origin $BRANCH')" block "$n: branch from a variable"
  run "$who" Bash "$(bash_in 'xargs git push origin < branches.txt')" block "$n: xargs git push"
  run "$who" Bash "$(bash_in 'python3 -c "import os; os.system(\"git push --force\")"')" block "$n: interpreter code that pushes"
  run "$who" Bash "$(bash_in 'git merge feature/x')" block "$n: git merge"
  run "$who" Bash "$(bash_in 'bash -c "gh pr merge 1"')" block "$n: gh pr merge in a shell"
  run "$who" Bash "$(bash_in 'bash -c "unterminated')" block "$n: unparseable command (unsure means block)"
  run "$who" Bash "$(bash_in 'bash -c "bash -c \"bash -c \\\"bash -c \\\\\\\"git push -f\\\\\\\"\\\"\\\"\""')" block "$n: deeply nested shells"
done
run builder Bash "$(bash_in 'git config --unset core.hooksPath')" block "unsetting hooksPath"
run builder Bash "$(bash_in 'git config alias.p "push origin main"')" block "defining a push alias"
run builder Bash "$(bash_in 'git config core.hooksPath')" allow "reading hooksPath"
run builder Bash "$(bash_in 'git --version')" allow "git --version"
# A pushing alias could hide a push: unknown git subcommands are blocked when the parser cannot tell
run builder Bash "$(bash_in 'git pushit origin main')" block "unknown git subcommand (possible alias)"
# Harmless text must still pass
run builder Bash "$(bash_in "git commit -m 'docs: explain that git push --force is blocked'")" allow "commit message mentioning --force"
run builder Bash "$(bash_in $'git commit -F - <<\'EOF\'\nexplain bash -c "git push origin main" is blocked\nEOF')" allow "heredoc commit message mentioning a push"
run builder Bash "$(bash_in "echo 'git push origin main'")" allow "echo of a quoted command is only text"
run builder Bash "$(bash_in 'grep -n "git push" docs/domain.md')" allow "grep for the words git push"
run builder Bash "$(bash_in 'git log --oneline')" allow "git log"
run builder Bash "$(bash_in 'git diff --stat')" allow "git diff"
run builder Bash "$(bash_in 'git -C . status')" allow "git -C status (read only)"
run builder Bash "$(bash_in 'bash scripts/dev-env.sh')" allow "running a script file"
run builder Bash "$(bash_in 'bash -c "pnpm test"')" allow "bash -c with a harmless command"
run tester  Bash "$(bash_in 'pnpm test 2>&1 | tail -5')" allow "tester pipes test output"
run shipper Bash "$(bash_in 'git status')" allow "shipper reads status"
run shipper Bash "$(bash_in 'gh pr view')" allow "shipper reads a PR"
# MCP tools must not get around the agent rules
run "" mcp__github__create_pull_request '{}' block "main session: MCP create pull request"
run "" mcp__github__merge_pull_request '{}' block "main session: MCP merge pull request"
run "" mcp__github__push_files '{}' block "main session: MCP push files"
run "" mcp__github__create_or_update_file '{}' block "main session: MCP write file to GitHub"
run "" mcp__github__delete_branch '{}' block "main session: MCP delete branch"
run builder mcp__github__create_pull_request '{}' block "builder: MCP create pull request"
run shipper mcp__github__create_pull_request '{}' block "shipper: no MCP at all (PRs go through gh)"
run shipper mcp__context7__get-library-docs '{}' block "shipper: no MCP tools"
run builder mcp__supabase__apply_migration '{}' block "builder: Supabase MCP write"
run builder mcp__supabase__execute_sql '{}' block "builder: Supabase MCP SQL"
run tester  mcp__supabase__execute_sql '{}' block "tester: Supabase MCP SQL"
run "" mcp__supabase__execute_sql '{}' block "main session: Supabase MCP SQL (read-only server only, owner runs SQL)"
run "" mcp__supabase__delete_project '{}' block "Supabase MCP delete project"
run "" mcp__supabase__pause_project '{}' block "Supabase MCP pause project"
run "" mcp__supabase__create_branch '{}' block "Supabase MCP create branch"
run "" mcp__supabase__list_tables '{}' allow "Supabase MCP read: list tables"
run builder mcp__context7__resolve-library-id '{}' allow "docs MCP read: resolve library"
run builder mcp__context7__get-library-docs '{}' allow "docs MCP read: get docs"
run tester  mcp__playwright__browser_snapshot '{}' allow "Playwright MCP: snapshot"
run tester  mcp__playwright__browser_navigate '{}' allow "Playwright MCP: navigate"
run tester  mcp__playwright__browser_run_code_unsafe '{}' block "Playwright: arbitrary code is blocked"
run tester  mcp__playwright__browser_evaluate '{}' block "Playwright: page JavaScript evaluation is blocked"
run tester  mcp__playwright__browser_file_upload '{}' block "Playwright: file upload is blocked"
run tester  mcp__playwright__browser_cookie_set '{}' block "Playwright: cookie writes are blocked"
run tester  mcp__playwright__browser_set_storage_state '{}' block "Playwright: storage state writes are blocked"
run tester  mcp__playwright__browser_route '{}' block "Playwright: request routing is blocked"
run tester  mcp__playwright__browser_click '{}' allow "Playwright: click"
run ""      mcp__supabase__list_extensions '{}' allow "Supabase MCP read: list extensions"
run ""      mcp__supabase__get_advisors '{}' allow "Supabase MCP read: advisors"
run ""      mcp__supabase__search_docs '{}' allow "Supabase MCP read: search docs"
run ""      mcp__supabase__deploy_edge_function '{}' block "Supabase MCP: deploy edge function"
run ""      mcp__supabase__create_project '{}' block "Supabase MCP: create project"
run ""      mcp__supabase__submit_feedback '{}' block "Supabase MCP: submit feedback sends data out"
run ""      mcp__expo__build_submit '{}' block "Expo MCP: submit build"
run ""      mcp__expo__sandbox_create '{}' block "Expo MCP: billable sandbox"
run ""      mcp__expo__read_documentation '{}' allow "Expo MCP: read documentation"
run builder mcp__context7__query-docs '{}' allow "Context7: query-docs"
run builder mcp__unknown__do_things '{}' block "unknown MCP tool is not assumed read-only"
# File edits
run shipper Edit "$(file_in "$ROOT/apps/api/src/x.ts")" block "shipper cannot edit files"
run tester  Edit "$(file_in "$ROOT/packages/domain/src/money.ts")" block "tester cannot edit product code"
run tester  Write "$(file_in "$ROOT/packages/domain/src/money.test.ts")" allow "tester can edit test files"
run tester  Write "$(file_in "$ROOT/.claude/evidence/abc.json")" allow "tester can write evidence"
run tester  Write "$(file_in "$ROOT/package.json")" block "tester cannot edit config"
run builder Write "$(file_in "$ROOT/.claude/hooks/guard.py")" block "builder cannot edit hooks"
run builder Write "$(file_in "$ROOT/.github/workflows/ci.yml")" block "builder cannot edit CI"
run builder Write "$(file_in "$ROOT/.claude/evidence/x.json")" block "builder cannot forge evidence"
run builder Write "$(file_in "$ROOT/packages/domain/src/money.ts")" allow "builder can edit product code"
run builder Write "$(file_in "$ROOT/.claude/skills/frontend-design/SKILL.md")" block "builder cannot edit installed skills"
run builder Write "$(file_in "$ROOT/.mcp.json")" block "builder cannot edit MCP config"
run builder Write "$(file_in "$ROOT/.env")" block "nobody edits .env"
run tester  Bash "$(bash_in 'sed -i s/a/b/ packages/domain/src/money.ts')" block "tester cannot rewrite files with sed"
run tester  Bash "$(bash_in 'echo x > packages/domain/src/money.ts')" block "tester cannot redirect into product code"
run tester  Bash "$(bash_in 'pnpm test 2>&1 | tail -5')" allow "tester can run tests"
run ""      Bash "$(bash_in 'git status')" allow "main session can read git status"

# git pre-push hook in a throwaway repository
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
git init -q --bare "$T/remote.git"
git init -q "$T/work"; cd "$T/work" || exit 1
git config user.email t@example.com; git config user.name t; git config core.hooksPath "$ROOT/.githooks"
git remote add origin "$T/remote.git"
git switch -q -c feature/t; echo a > a; git add a; git commit -q -m a
sha=$(git rev-parse HEAD); mkdir -p .claude/evidence
ph() { git push -q "$@" >/dev/null 2>&1; echo $?; }
ok()  { pass=$((pass+1)); echo "PASS  $1"; }
bad() { fail=$((fail+1)); echo "FAIL  $1"; }

[ "$(ph origin feature/t)" != 0 ] && ok "pre-push blocks without evidence" || bad "pre-push allowed without evidence"
echo "{\"sha\":\"0000\",\"result\":\"PASS\"}" > ".claude/evidence/$sha.json"
[ "$(ph origin feature/t)" != 0 ] && ok "pre-push blocks evidence naming another SHA" || bad "pre-push allowed stale evidence"
echo "{\"sha\":\"$sha\",\"result\":\"FAIL\"}" > ".claude/evidence/$sha.json"
[ "$(ph origin feature/t)" != 0 ] && ok "pre-push blocks a FAIL" || bad "pre-push allowed a FAIL"
echo "{\"sha\":\"$sha\",\"result\":\"PASS\"}" > ".claude/evidence/$sha.json"
[ "$(ph origin feature/t)" = 0 ] && ok "pre-push allows a matching PASS" || bad "pre-push blocked a matching PASS"
[ "$(ph origin feature/t:main)" != 0 ] && ok "pre-push blocks pushing to main" || bad "pre-push allowed main"
# the shipper guard allows a legitimate push when evidence matches HEAD in that repository
jq -n --arg c "$T/work" '{agent_type:"shipper",tool_name:"Bash",tool_input:{command:"git push -u origin feature/t"},cwd:$c}' | python3 -I "$GUARD" >/dev/null 2>&1 \
  && ok "guard allows the shipper's push with a matching PASS" || bad "guard blocked a legitimate shipper push"
echo "{\"sha\":\"$sha\",\"result\":\"FAIL\"}" > ".claude/evidence/$sha.json"
jq -n --arg c "$T/work" '{agent_type:"shipper",tool_name:"Bash",tool_input:{command:"git push -u origin feature/t"},cwd:$c}' | python3 -I "$GUARD" >/dev/null 2>&1 \
  && bad "guard allowed a shipper push after a FAIL" || ok "guard blocks the shipper's push after a FAIL"
echo "{\"sha\":\"$sha\",\"result\":\"PASS\"}" > ".claude/evidence/$sha.json"
# force push: rewrite history so the remote tip is not an ancestor
git commit -q --amend -m "a rewritten"; sha2=$(git rev-parse HEAD)
echo "{\"sha\":\"$sha2\",\"result\":\"PASS\"}" > ".claude/evidence/$sha2.json"
[ "$(ph -f origin feature/t)" != 0 ] && ok "pre-push blocks a force push" || bad "pre-push allowed a force push"
[ "$(ph origin :feature/t)" != 0 ] && ok "pre-push blocks branch deletion" || bad "pre-push allowed deletion"

echo; echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
