#!/usr/bin/env python3
"""PreToolUse guard for PartnerSync (ADR 0013).

Reads the hook JSON on stdin. Subagents are identified by `agent_type` (builder, tester, shipper).
A missing agent_type means the main session. Exit 2 = block (stderr is shown to the model).
Local hooks can be bypassed, so CI and protected main are the real backstop.
"""
import json
import os
import re
import subprocess
import sys

TEST_PATH = re.compile(
    r"(\.(test|spec)\.[cm]?[jt]sx?$)|(/tests?/)|(/__tests__/)|(/e2e/)|(/evals?/)|(/verified/)|(/\.claude/evidence/)|(/test-reports/)"
)
PROTECTED = re.compile(r"(/\.claude/(settings[^/]*\.json|hooks/|agents/))|(/\.githooks/)|(/\.github/)|(/\.claude/evidence/)")
SECRETISH = re.compile(r"(^|/)\.env(\.[^/]*)?$")


def deny(msg):
    print(f"BLOCKED by PartnerSync guard: {msg}", file=sys.stderr)
    sys.exit(2)


def git(*args, cwd=None):
    try:
        return subprocess.run(["git", *args], capture_output=True, text=True, cwd=cwd, timeout=20).stdout.strip()
    except Exception:
        return ""


def check_file(agent, path):
    p = path.replace("\\", "/")
    if SECRETISH.search(p) and not p.endswith(".env.example"):
        deny("editing .env files is not allowed; the owner fills credentials")
    if agent is None:
        return
    if agent == "shipper":
        deny("shipper never edits files")
    if agent == "tester":
        if not TEST_PATH.search(p):
            deny(f"tester may only edit test files, evals, verified/ models or evidence, not {path}")
        return
    if agent == "builder":
        if PROTECTED.search(p):
            deny(f"builder may not edit guardrail, CI or evidence files: {path}")
        return
    deny(f"unknown agent {agent}")


FORCE = re.compile(r"(^|\s)(--force\b|--force-with-lease\b|-f\b|--delete\b|-d\b|--mirror\b)|\s\+\S")
MAIN_REF = re.compile(r"(^|[\s:/+])(main|master)(\s|$)|refs/heads/(main|master)")
DEPLOY = re.compile(
    r"\b(vercel\s+(deploy|--prod|promote|rollback)|flyctl\s+deploy|fly\s+deploy|render\s+deploy|supabase\s+(db\s+push|projects\s+create|link)|"
    r"eas\s+(build|submit|update)(?!.*--local)|docker\s+push|npm\s+publish|pnpm\s+publish|gh\s+release|terraform\s+apply|aws\s+|gcloud\s+)\b"
)
CHAIN = re.compile(r"[;&|`<>]|\$\(|\n")
SHIPPER_ALLOWED = [
    r"^git (status|log|rev-parse|diff|show|remote -v|branch --show-current|branch -vv)\b",
    r"^git push( -u)? origin [A-Za-z0-9._/-]+$",
    r"^gh pr (create|view|status)\b",
    r"^(ls|cat) [^;&|`$<>]*$",
    r"^jq \S+ \.claude/evidence/[0-9a-f]{7,40}\.json$",
]


def head_sha(cwd):
    return git("rev-parse", "HEAD", cwd=cwd)


def evidence_ok(cwd):
    sha = head_sha(cwd)
    root = git("rev-parse", "--show-toplevel", cwd=cwd) or cwd
    f = os.path.join(root, ".claude", "evidence", f"{sha}.json")
    try:
        d = json.load(open(f))
    except Exception:
        return False, f"no tester evidence file for HEAD {sha[:10]}"
    if d.get("result") != "PASS" or d.get("sha") != sha:
        return False, f"tester evidence for {sha[:10]} is not a PASS for this exact commit"
    return True, ""


def sanitize(cmd):
    """Drop heredoc bodies and quoted strings so words inside messages or file contents do not trigger
    the lexical rules. Push rules use the raw command, so quoting cannot hide a push target."""
    out = re.sub(r"<<-?\s*['\"]?(\w+)['\"]?[^\n]*\n.*?\n\s*\1\b", " ", cmd, flags=re.S)
    out = re.sub(r"'[^']*'|\"[^\"]*\"", "''", out)
    return out


def check_bash(agent, cmd, cwd):
    c = cmd.strip()
    cs = sanitize(c)
    if re.search(r"--no-verify|--no-gpg-sign\b|core\.hooksPath|hooksPath", cs):
        deny("bypassing git hooks is not allowed")
    if re.search(r"\bgit\s+(merge|rebase\s+.*main)\b|\bgh\s+pr\s+merge\b", cs):
        deny("merging is done by the owner")
    if DEPLOY.search(cs):
        deny("deploying or creating cloud resources needs the owner's explicit yes")
    if re.search(r"\bgit\s+push\b", c):
        if agent != "shipper":
            deny("only the shipper pushes, and only after a matching tester PASS")
        if FORCE.search(c.split("push", 1)[1]) or MAIN_REF.search(c.split("push", 1)[1]):
            deny("no force pushes, deletes or pushes to main")
        ok, why = evidence_ok(cwd)
        if not ok:
            deny(why)
    if re.search(r"\bgit\s+(checkout|switch)\s+(-f\s+)?(main|master)\b|\bgit\s+branch\s+-[dD]\s+(main|master)\b|\bgit\s+reset\s+--hard\s+\S*(origin|main|master)", c):
        if agent in ("builder", "tester", "shipper"):
            deny("subagents do not switch to or reset main")
    if re.search(r"\bgh\s+pr\s+create\b", c) and agent != "shipper":
        deny("only the shipper opens pull requests")
    if re.search(r"\bsudo\b|rm\s+-rf\s+(/|~|\.git\b)", cs):
        deny("destructive or privileged command")
    if re.search(r"\b(cat|less|head|tail|grep|source)\b[^|;&]*\s\.env(\s|$)", cs) and agent:
        deny("subagents do not read .env")

    if agent == "shipper":
        if CHAIN.search(c):
            deny("shipper commands cannot be chained or redirected")
        if not any(re.search(p, c) for p in SHIPPER_ALLOWED):
            deny("shipper may only run git status/log/diff/push of the feature branch and gh pr create/view")
    if agent == "builder":
        if re.search(r"\bgh\b", c):
            deny("builder does not use gh")
    if agent == "tester":
        if re.search(r"\bsed\s+-i|\bperl\s+-p?i|\btee\b|\bgit\s+apply\b|\bgit\s+(restore|checkout)\s+--", c):
            deny("tester may not rewrite files with shell tools")
        # allow 2>&1 and redirects to /dev/null or evidence/test paths only
        for m in re.finditer(r"(?<![0-9&])>>?\s*([^\s;&|]+)", c):
            target = m.group(1)
            if target in ("/dev/null",) or TEST_PATH.search("/" + target.lstrip("./")) or target.startswith("&"):
                continue
            deny(f"tester may not redirect output into {target}")
        if re.search(r"\bgit\s+commit\b", c):
            staged = git("diff", "--cached", "--name-only", cwd=cwd).splitlines()
            bad = [f for f in staged if not TEST_PATH.search("/" + f)]
            if bad:
                deny("tester commits may contain only test files; staged non-test files: " + ", ".join(bad[:5]))


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    agent = data.get("agent_type")
    if agent not in (None, "builder", "tester", "shipper"):
        agent = "unknown" if agent else None
    tool = data.get("tool_name", "")
    inp = data.get("tool_input") or {}
    cwd = data.get("cwd") or os.getcwd()
    try:
        if tool == "Bash":
            check_bash(agent, inp.get("command", ""), cwd)
        elif tool in ("Edit", "Write", "NotebookEdit"):
            check_file(agent, inp.get("file_path") or inp.get("notebook_path") or "")
    except SystemExit:
        raise
    except Exception as e:  # fail closed for subagents, open for the main session
        if agent:
            deny(f"guard error ({e}); subagent action refused")
        print(f"guard warning: {e}", file=sys.stderr)
    sys.exit(0)


main()
