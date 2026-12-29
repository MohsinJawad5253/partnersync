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
