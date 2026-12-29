#!/usr/bin/env python3
"""PreToolUse guard for PartnerSync (ADR 0013).

THIS IS A GUARDRAIL, NOT A SECURITY BOUNDARY. It catches mistakes and obvious attempts by the agents.
It cannot analyse code inside scripts or interpreters (python, node, make, pnpm scripts) and a determined
actor can edit or remove it. The real controls are protected `main` on GitHub plus required CI checks,
and the owner doing every merge. See docs/guardrails.md.

Reads the hook JSON on stdin. Subagents are identified by `agent_type` (builder, tester, shipper); a missing
agent_type means the main session. Exit 2 blocks the call and shows stderr to the model.

Bash commands are tokenised with a small shell-aware parser (quotes, escapes, heredocs, command
substitution, operators). Anything the parser cannot understand is blocked ("when unsure, block").
Words inside quoted data, such as a commit message, are data and do not trigger rules.
"""
import fnmatch
import glob
import json
import os
import re
import shlex
import subprocess
import sys

# Paths are normalised with pathkey() first: "./.claude/x" and ".claude/x" and "a/../.claude/x" all become
# "/.claude/x/" so the patterns below see one form. (A bug in an earlier version used lstrip and missed these.)
TEST_PATH = re.compile(
    r"(\.(test|spec)\.[cm]?[jt]sx?/$)|(/tests?/)|(/__tests__/)|(/e2e/)|(/evals?/)|(/verified/)|(/\.claude/evidence/)|(/test-reports/)"
)
PROTECTED = re.compile(
    r"(/\.claude/(settings[^/]*\.json|hooks|agents|skills|evidence)/)|(/\.claude/$)|(/\.agents/)|(/\.githooks/)|(/\.github/)|(/\.mcp\.json/)"
    r"|(/\.git/)|(/\.(zshrc|bashrc|zprofile|zshenv|bash_profile|profile)/)"
)
# Credentials and key stores that agents never read (compared in lower case after pathkey()).
SECRET_PATH = re.compile(
    r"(/\.ssh/)|(/\.aws/)|(/\.gnupg/)|(/\.config/gh/)|(/\.npmrc/)|(/\.netrc/)|(/\.docker/config\.json/)|(/\.kube/)"
    r"|(/library/keychains/)|(/\.git-credentials/)"
)
SCRATCH = re.compile(r"^/(private/)?(tmp|var/folders)/")
HOME = os.path.expanduser("~")


def in_scratch(p):
    """The tester may work freely in throwaway folders. Tests switch this off with GUARD_NO_SCRATCH=1."""
    return os.environ.get("GUARD_NO_SCRATCH") != "1" and bool(SCRATCH.search(p))


def expand_home(p):
    p = p.replace("${HOME}", HOME).replace("$HOME", HOME)
    if p == "~" or p.startswith("~/"):
        p = HOME + p[1:]
    return p


def brace_expand(w, limit=64):
    m = re.search(r"\{([^{}]*,[^{}]*)\}", w)
    if not m:
        return [w]
    out = []
    for part in m.group(1).split(","):
        out += brace_expand(w[: m.start()] + part + w[m.end() :], limit)
        if len(out) > limit:
            break
    return out[:limit]
ENV_NAMES = (".env", ".env.local", ".env.production", ".env.development", ".env.test")


CWD = os.getcwd()
GUARD_ROOT = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
EVIDENCE = re.compile(r"/\.claude/evidence/")


def repo_root_of(q):
    d = q
    while True:
        if os.path.lexists(os.path.join(d, ".git")):
            return d
        nd = os.path.dirname(d)
        if nd == d:
            return None
        d = nd


def pathkey(p):
    """One normal form for a path: symlinks resolved, relative to the enclosing git checkout, lower case."""
    q = expand_home(p) if p else "."
    if not os.path.isabs(q):
        q = os.path.join(CWD, q)
    q = os.path.realpath(q)
    root = repo_root_of(q)
    rel = os.path.relpath(q, root) if root else q.lstrip("/")
    rel = "" if rel == "." else rel
    return ("/" + rel.lstrip("/") + "/").lower()


def pathkeys(p):
    """Keys for a path word; a glob (.cl*, .claude/hoo*/x) is expanded against the real folder contents too."""
    q = expand_home(p) if p else "."
    if re.search(r"[*?\[]", q):
        base = q if os.path.isabs(q) else os.path.join(CWD, q)
        hits = glob.glob(base)
        if hits:
            return [pathkey(h) for h in hits] + [pathkey(p)]
    return [pathkey(p)]


def env_glob(word):
    """True for a glob word (.e*, .en?, .e[n]v, .*) that could match a real env file."""
    base = os.path.basename(word.rstrip("/")).lower()
    if not re.search(r"[*?\[]", base):
        return False
    if not base.startswith("."):
        return False
    return any(fnmatch.fnmatchcase(n, base) for n in ENV_NAMES)


def env_file_word(w):
    """A word that names or could expand to an env file (case-insensitive, braces, globs). .env.example is fine."""
    return any(ENV_FILE.search(c) or env_glob(c) for c in brace_expand(w))


def env_glob_tool(word):
    """Glob and Grep tools match dotfiles, so a pattern such as *.env or **/.e* also counts."""
    for cand in brace_expand(word):
        base = os.path.basename(cand.rstrip("/")).lower()
        if base == ".env.example":
            continue
        if ENV_FILE.search(cand):
            return True
        if not re.search(r"[*?\[]", base):
            continue
        if base.startswith(".") or "env" in base:
            if any(fnmatch.fnmatchcase(n, base) for n in ENV_NAMES):
                return True
    return False
ENV_FILE = re.compile(r"(^|/)\.env(\.(?!example$)[^/]*)?$", re.I)

MAIN_NAME = re.compile(r"(^|/)(main|master)$")


class Unsure(Exception):
    pass


def deny(msg):
    print(f"BLOCKED by PartnerSync guard: {msg}", file=sys.stderr)
    sys.exit(2)


def git(*args, cwd=None):
    try:
        return subprocess.run(["git", *args], capture_output=True, text=True, cwd=cwd, timeout=20).stdout.strip()
    except Exception:
        return ""


# --------------------------------------------------------------------------------------
# Shell tokenizer
# --------------------------------------------------------------------------------------
class Word:
    __slots__ = ("text", "expand", "subst")

    def __init__(self):
        self.text = ""
        self.expand = False  # contains $VAR, ${...} or $((...)) that we cannot resolve
        self.subst = False  # contains a command substitution (analysed separately)


OPS = ["&&", "||", ";;", "|&", ">>", ">&", "<&", "&>", ">|", "<<<", "<<-", "<<", ";", "|", "&", "(", ")", "<", ">"]
REDIRECTS = {">", ">>", ">&", "&>", ">|", "<", "<&", "<<<"}
SEPARATORS = {";", "&&", "||", "|", "|&", "&", ";;", "\n", "(", ")"}


def _match_paren(s, i):
    """s[i] is just after '$('. Return index after the matching ')'."""
    depth, n = 1, len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c == "'":
            j = s.find("'", i + 1)
            if j < 0:
                raise Unsure("unterminated quote in substitution")
            i = j + 1
            continue
        if c == '"':
            i += 1
            while i < n and s[i] != '"':
                i += 2 if s[i] == "\\" else 1
            i += 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise Unsure("unterminated command substitution")


def tokenize(s):
    """Return (tokens, substs, heredocs). tokens: ('w', Word) | ('op', str) | ('hd', index)."""
    toks, substs, heredocs = [], [], []
    pending = []
    i, n = 0, len(s)
    cur = None

    def flush():
        nonlocal cur
        if cur is not None:
            toks.append(("w", cur))
            cur = None

    def ensure():
        nonlocal cur
        if cur is None:
            cur = Word()
        return cur

    while i < n:
        c = s[i]
        if c in " \t":
            flush()
            i += 1
            continue
        if c == "\\" and i + 1 < n and s[i + 1] == "\n":
            i += 2
            continue
        if c == "#" and cur is None:
            j = s.find("\n", i)
            i = n if j < 0 else j
            continue
        if c == "\n":
            flush()
            toks.append(("op", "\n"))
            i += 1
            for hd in pending:
                delim, strip, idx = hd
                lines = []
                while True:
                    if i >= n:
                        raise Unsure("unterminated heredoc")
                    j = s.find("\n", i)
                    line = s[i:] if j < 0 else s[i:j]
                    i = n if j < 0 else j + 1
                    check = line.lstrip("\t") if strip else line
                    if check == delim:
                        break
                    lines.append(line)
                heredocs[idx]["body"] = "\n".join(lines)
            pending = []
            continue
        if c == "\\":
            w = ensure()
            if i + 1 < n:
                w.text += s[i + 1]
            i += 2
            continue
        if c == "'":
            j = s.find("'", i + 1)
            if j < 0:
                raise Unsure("unterminated single quote")
            ensure().text += s[i + 1 : j]
            i = j + 1
            continue
        if c == '"':
            w = ensure()
            i += 1
            while True:
                if i >= n:
                    raise Unsure("unterminated double quote")
                d = s[i]
                if d == '"':
                    i += 1
                    break
                if d == "\\" and i + 1 < n:
                    nxt = s[i + 1]
                    w.text += nxt if nxt in '"\\$`\n' else "\\" + nxt
                    i += 2
                    continue
                if d == "$" and s.startswith("$(", i) and not s.startswith("$((", i):
                    j = _match_paren(s, i + 2)
                    substs.append(s[i + 2 : j - 1])
                    w.subst = True
                    w.text += "\0"
                    i = j
                    continue
                if d == "`":
                    j = s.find("`", i + 1)
                    if j < 0:
                        raise Unsure("unterminated backtick")
                    substs.append(s[i + 1 : j])
                    w.subst = True
                    w.text += "\0"
                    i = j + 1
                    continue
                if d == "$" and i + 1 < n and (s[i + 1].isalpha() or s[i + 1] in "_{(@*#?!$0123456789"):
                    w.expand = True
                w.text += d
                i += 1
            continue
        if c == "$" and i + 1 < n and s[i + 1] in "'\"":
            raise Unsure("ANSI-C or locale quoting ($'...') is not understood")
        if c == "$" and s.startswith("$((", i):
            w = ensure()
            w.expand = True
            j = _match_paren(s, i + 2)
            w.text += s[i:j]
            i = j
            continue
        if c == "$" and s.startswith("$(", i):
            w = ensure()
            j = _match_paren(s, i + 2)
            substs.append(s[i + 2 : j - 1])
            w.subst = True
            w.text += "\0"
            i = j
            continue
        if s.startswith("<(", i) or s.startswith(">(", i):
            j = _match_paren(s, i + 2)
            substs.append(s[i + 2 : j - 1])
            ensure().subst = True
            i = j
            continue
        if c == "`":
            j = s.find("`", i + 1)
            if j < 0:
                raise Unsure("unterminated backtick")
            substs.append(s[i + 1 : j])
            w = ensure()
            w.subst = True
            w.text += "\0"
            i = j + 1
            continue
        if c == "$" and i + 1 < n and (s[i + 1].isalpha() or s[i + 1] in "_{@*#?!$0123456789"):
            ensure().expand = True
            ensure().text += c
            i += 1
            continue
        op = next((o for o in OPS if s.startswith(o, i)), None)
        if op is not None:
            # a bare number right before a redirect is a file descriptor
            if cur is not None and cur.text.isdigit() and op in REDIRECTS | {"<<", "<<-"}:
                cur = None
            flush()
            i += len(op)
            if op in ("<<", "<<-"):
                while i < n and s[i] in " \t":
                    i += 1
                dw = Word()
                quoted = False
                while i < n and s[i] not in " \t\n;|&<>()":
                    if s[i] in "'\"":
                        q = s[i]
                        j = s.find(q, i + 1)
                        if j < 0:
                            raise Unsure("bad heredoc delimiter")
                        dw.text += s[i + 1 : j]
                        quoted = True
                        i = j + 1
                    elif s[i] == "\\":
                        dw.text += s[i + 1 : i + 2]
                        quoted = True
                        i += 2
                    else:
                        dw.text += s[i]
                        i += 1
                if not dw.text:
                    raise Unsure("heredoc without delimiter")
                heredocs.append({"delim": dw.text, "quoted": quoted, "body": None})
                pending.append((dw.text, op == "<<-", len(heredocs) - 1))
                toks.append(("op", "<<"))
                toks.append(("hd", len(heredocs) - 1))
                continue
            toks.append(("op", op))
            continue
        w = ensure()
        w.text += c
        i += 1
    flush()
    if pending:
        raise Unsure("heredoc body missing")
    for h in heredocs:
        if h["body"] is None:
            raise Unsure("heredoc body missing")
    return toks, substs, heredocs


class Segment:
    def __init__(self):
        self.words = []
        self.redirs = []  # (op, Word|None)
        self.hds = []
        self.herestrings = []
        self.piped_in = False


def segments(toks):
    segs, cur, after_pipe = [], Segment(), False
    it = iter(range(len(toks)))
    i = 0
    while i < len(toks):
        kind, val = toks[i]
        if kind == "op" and val in SEPARATORS:
            if cur.words or cur.redirs or cur.hds or cur.herestrings:
                segs.append(cur)
            after_pipe = val in ("|", "|&")
            cur = Segment()
            cur.piped_in = after_pipe
            i += 1
            continue
        if kind == "op" and val in REDIRECTS:
            target = None
            if i + 1 < len(toks) and toks[i + 1][0] == "w":
                target = toks[i + 1][1]
                i += 1
            if val == "<<<":
                cur.herestrings.append(target)
            else:
                cur.redirs.append((val, target))
            i += 1
            continue
        if kind == "op" and val == "<<":
            if i + 1 < len(toks) and toks[i + 1][0] == "hd":
                cur.hds.append(toks[i + 1][1])
                i += 1
            i += 1
            continue
        if kind == "w":
            cur.words.append(val)
        i += 1
    if cur.words or cur.redirs or cur.hds or cur.herestrings:
        segs.append(cur)
    return segs


# --------------------------------------------------------------------------------------
# Rules
# --------------------------------------------------------------------------------------
SHELLS = {"bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh"}
INTERPRETERS = {"python", "python3", "node", "deno", "bun", "ruby", "perl", "php", "osascript", "pwsh", "lua", "tsx", "ts-node"}
DATA_READERS = {"cat", "tee", "git", "jq", "sed", "awk", "tr", "wc", "sort", "head", "tail", "grep", "rg", "base64", "cut", "uniq", "less", "more", "sponge", "xargs", "diff", "gh"}
KEEP_WORDS = {"if", "then", "else", "elif", "do", "while", "until", "!", "{"}
SKIP_WORDS = {"fi", "done", "}", "for", "case", "esac", "select", "in"}
# Programs that run other programs, open remote shells or schedule work: not for agents.
NO_RUN = {
    "arch", "script", "lldb", "gdb", "strace", "dtruss", "dtrace", "tmux", "screen", "expect", "launchctl", "nc", "ncat",
    "netcat", "sftp", "ftp", "telnet", "socat", "at", "crontab", "alias", "shopt", "compgen", "security", "dscl",
    "vi", "vim", "nvim", "emacs", "nano", "ed", "ex",
}
WRAPPER_VALUE_OPTS = {
    "timeout": {"-k", "-s", "--kill-after", "--signal"},
    "caffeinate": {"-t", "-w"},
    "nice": {"-n"},
    "ionice": {"-c", "-n", "-p", "-t"},
    "stdbuf": {"-i", "-o", "-e"},
    "watch": {"-n", "-d"},
    "time": {"-f", "-o"},
    "xcrun": {"-sdk", "--sdk", "-toolchain", "--toolchain"},
}
KNOWN_GIT = {
    "add", "am", "apply", "archive", "bisect", "blame", "branch", "cat-file", "check-ignore", "checkout", "cherry-pick",
    "clean", "clone", "commit", "config", "count-objects", "describe", "diff", "diff-tree", "fetch", "filter-branch",
    "for-each-ref", "format-patch", "gc", "grep", "hash-object", "init", "log", "ls-files", "ls-remote", "ls-tree",
    "merge", "merge-base", "mv", "notes", "pull", "push", "rebase", "reflog", "remote", "reset", "restore", "rev-list",
    "rev-parse", "revert", "rm", "shortlog", "show", "show-ref", "stash", "status", "submodule", "switch", "symbolic-ref",
    "tag", "update-ref", "version", "worktree", "var", "bundle", "filter-repo", "fsck", "prune", "repack",
}
DEPLOY_TOOLS = {
    "vercel", "flyctl", "fly", "render", "netlify", "wrangler", "firebase", "heroku", "terraform", "pulumi", "kubectl",
    "helm", "aws", "gcloud", "az", "doctl", "railway", "ssh", "scp", "rsync",
}
READ_ENV_CMDS = {"cat", "less", "more", "head", "tail", "grep", "rg", "sed", "awk", "xxd", "strings", "base64", "cp", "mv", "od", "bat", "source", ".", "nl", "tac", "cut"}
GH_READ = {("pr", "view"), ("pr", "status"), ("pr", "list"), ("pr", "checks"), ("pr", "diff"), ("run", "view"), ("run", "list"), ("auth", "status")}
SHIPPER_GIT_READ = {"status", "log", "rev-parse", "diff", "show"}


def clean_cmd_name(t):
    return os.path.basename(t).lower()  # macOS file names are case-insensitive: "GIT" runs git


def scan_code(code, agent):
    """Interpreter source is not analysed. Block it if it obviously touches forbidden operations."""
    if re.search(r"\bgit\b[^\n]{0,60}\b(push|merge|pull)\b", code) or re.search(r"--no-verify|hooksPath|--force\b", code):
        deny("interpreter code mentions pushing, merging or skipping hooks")
    if re.search(r"\bgh\b[^\n]{0,30}\b(pr\s+(create|merge)|api|repo|release|secret|workflow)\b", code):
        deny("interpreter code mentions a GitHub write action")
    if re.search(r"\b(vercel|flyctl|supabase|terraform|kubectl)\b", code):
        deny("interpreter code mentions a deploy or cloud tool")
    if re.search(r"keychain|find-generic-password|find-internet-password", code, re.I):
        deny("interpreter code mentions the keychain")
    if agent and re.search(r"\.claude/(hooks|agents|skills|settings|evidence)|\.githooks|\.github/", code):
        deny("interpreter code touches guardrail files")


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


def short_flags(args):
    """Letters of clustered short options such as -am or -nm, up to the first value-taking letter."""
    letters = []
    for a in args:
        if re.fullmatch(r"-[A-Za-z]+", a):
            for ch in a[1:]:
                letters.append(ch)
                if ch in "mFCctSu":
                    break
    return letters


def check_git(agent, argv, words, cwd, ctx):
    i = 1
    cfg = []
    while i < len(argv):
        a = argv[i]
        if a in ("-C", "--git-dir", "--work-tree", "--namespace"):
            i += 2
        elif a == "-c":
            if i + 1 >= len(argv):
                raise Unsure("git -c without value")
            cfg.append(argv[i + 1])
            i += 2
        elif a.startswith(("--git-dir=", "--work-tree=", "--namespace=")) or a in ("--no-pager", "-P", "-p", "--paginate", "--bare", "--no-replace-objects"):
            i += 1
        elif a in ("--version", "--help", "-h", "--html-path", "--man-path", "--info-path", "--exec-path"):
            return
        elif a.startswith("-"):
            raise Unsure(f"git option {a}")
        else:
            break
    if i >= len(argv):
        return
    sub, rest = argv[i], argv[i + 1 :]
    if sub == "push" and i != 1:
        deny("git global options (-C, -c, --git-dir, --work-tree) are not allowed with push")
    for kv in cfg:
        key = kv.split("=", 1)[0].lower()
        if re.match(r"^(core\.|alias\.|include|protocol\.|credential\.|filter\.|user\.|author\.|committer\.|url\.|http\.|safe\.)", key):
            deny(f"git -c {key} is not allowed")
    if sub not in KNOWN_GIT:
        raise Unsure(f"unknown git subcommand {sub!r} (could be an alias)")
    wi = i + 1  # index into words for expansion checks
    if any(a.startswith(("--upload-pack", "--receive-pack", "--exec=", "--exec-path=")) for a in rest):
        deny("git options that run a program (--upload-pack, --receive-pack, --exec) are not allowed")
    if any(a == "--output" or a.startswith(("--output=", "--output-directory")) for a in rest):
        deny("git --output writes files and is not allowed")
    if sub in ("archive", "format-patch") and any(a == "-o" or (a.startswith("-o") and not a.startswith("--")) for a in rest):
        deny(f"git {sub} -o writes files and is not allowed")
    if sub == "submodule" and "foreach" in rest:
        deny("git submodule foreach runs arbitrary commands")
    if sub == "bisect" and "run" in rest:
        deny("git bisect run runs arbitrary commands")
    if sub == "rebase" and any(a in ("--exec", "-x") or a.startswith("--exec=") for a in rest):
        deny("git rebase --exec runs arbitrary commands")
    if sub == "filter-branch":
        deny("git filter-branch runs arbitrary shell filters")
    if sub == "push":
        if agent != "shipper":
            deny("only the shipper pushes, and only after a matching tester PASS")
        if cfg:
            deny("no git -c options on push")
        if any(w.expand or w.subst for w in words[wi:]):
            raise Unsure("variable or substitution in git push arguments")
        pos = []
        for a in rest:
            if a.startswith("-"):
                if a in ("-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose", "--porcelain"):
                    continue
                deny(f"git push option {a} is not allowed (no force, delete, mirror, all, dry run tricks or hook skipping)")
            pos.append(a)
        if len(pos) != 2 or pos[0] != "origin":
            deny("shipper pushes exactly: git push [-u] origin <feature-branch>")
        ref = pos[1]
        if ref.startswith("+") or ":" in ref or not re.fullmatch(r"[A-Za-z0-9._/-]+", ref):
            deny(f"refspec {ref!r} is not a plain branch name")
        if MAIN_NAME.search(ref) or ref in ("HEAD", "@") or ref.startswith(("refs/", "-")):
            deny("pushing to main, master, HEAD or full ref names is not allowed")
        ok, why = evidence_ok(cwd)
        if not ok:
            deny(why)
        return
    if sub == "commit":
        if any(a.startswith("--author") or a == "--reset-author" for a in rest):
            deny("commit identity is set by the owner's git config, not per commit")
        if agent == "tester" and ("a" in short_flags(rest) or "--all" in rest):
            deny("tester commits only staged test files (no commit -a)")
        if any(a.startswith("--no-v") and "--no-verify".startswith(a) for a in rest) or "--no-gpg-sign" in rest or "n" in short_flags(rest):
            deny("skipping hooks on commit (--no-verify, -n) is not allowed")
        if agent == "tester":
            staged = git("diff", "--cached", "--name-only", cwd=cwd).splitlines()
            bad = [f for f in staged if not TEST_PATH.search("/" + f)]
            if bad:
                deny("tester commits may contain only test files; staged non-test files: " + ", ".join(bad[:5]))
        return
    if sub == "merge":
        deny("merging is done by the owner")
    if agent == "tester" and sub == "commit" and ("a" in short_flags(rest) or "--all" in rest):
        deny("tester commits only staged test files (no commit -a)")
    if agent == "tester" and sub == "stash" and rest[:1] in (["list"], ["show"]):
        pass
    elif agent == "tester" and sub in ("stash", "apply", "restore", "rm", "mv", "clean", "reset", "update-index", "revert", "cherry-pick", "am", "read-tree", "checkout-index"):
        deny(f"tester may not change tracked files with git {sub}")
    if agent and sub in ("rm", "mv", "checkout", "restore", "reset", "clean", "apply", "update-index", "stash", "revert", "cherry-pick", "am", "read-tree", "checkout-index", "worktree", "clone", "init", "archive", "format-patch", "bundle", "submodule", "hash-object"):
        if any(PROTECTED.search(k) for a in rest if not a.startswith("-") for k in pathkeys(a)):
            deny(f"git {sub} on guardrail, skill, CI, MCP or evidence files is not allowed for agents")
    if sub in ("pull", "rebase", "filter-branch", "filter-repo", "symbolic-ref", "am") and agent:
        deny(f"git {sub} is not allowed for agents")
    if sub in ("checkout", "switch") and agent:
        if any(MAIN_NAME.search(a) for a in rest if not a.startswith("-")):
            deny("agents do not switch to main")
    if sub == "reset" and agent and "--hard" in rest and any(re.search(r"(origin|main|master)", a) for a in rest if not a.startswith("-")):
        deny("agents do not hard-reset to origin or main")
    if sub == "branch" and any(a in ("-d", "-D", "--delete", "-m", "-M", "-f", "--force") for a in rest) and any(MAIN_NAME.search(a) for a in rest):
        deny("main branch is not modified by agents")
    if sub == "update-ref" and re.search(r"refs/heads/(main|master)", " ".join(rest)):
        deny("agents do not rewrite main")
    if sub == "config":
        joined = " ".join(rest).lower()
        changing_flag = any(a in ("--unset", "--unset-all", "--replace-all", "--add", "--edit", "-e", "--rename-section", "--remove-section") for a in rest)
        positional = [a for a in rest if not a.startswith("-")]
        reading = not changing_flag and (any(a in ("--get", "--get-all", "--list", "-l", "--get-regexp") for a in rest) or len(positional) == 1)
        if not reading and re.search(r"hookspath|^alias\.|\balias\.|\buser\.|author|committer|\bcore\.|credential|\burl\.", joined):
            deny("changing git hooks path, aliases, identity or credentials is not allowed")
    if sub == "bundle" and agent:
        deny("agents do not create git bundles (they copy the whole history)")
    if sub == "commit" and any(a.startswith("--author") or a == "--reset-author" for a in rest):
        deny("commit identity is set by the owner's git config, not per commit")
    if sub == "remote" and agent and rest and rest[0] in ("add", "set-url", "remove", "rm", "rename"):
        deny("agents do not change remotes")


def check_gh(agent, argv):
    sub = tuple(argv[1:3])
    if sub[:2] == ("pr", "create"):
        if agent != "shipper":
            deny("only the shipper opens pull requests")
        return
    if sub in GH_READ:
        return
    deny("only read-only gh commands are allowed (and gh pr create for the shipper); merging and settings are done by the owner")


def check_simple(agent, argv, words, seg, cwd, depth, ctx):
    name = clean_cmd_name(argv[0])
    w0 = words[0]
    if w0.expand or w0.subst:
        raise Unsure("command name comes from a variable or substitution")
    if re.search(r"[*?\[]", w0.text):
        raise Unsure("glob characters in the command name")
    if name in ("sudo", "doas", "su"):
        deny("privileged commands are not allowed")
    if name in NO_RUN:
        deny(f"{name} runs other programs, opens remote shells or schedules work; not allowed")
    if name in ("docker", "podman"):
        check_docker(argv, cwd)
    if agent:
        check_writes(agent, name, argv, cwd)
        check_mentions(agent, name, argv)
    safe_for_names = name in ("ls", "test", "[", "stat", "echo", "printf", "basename", "dirname", "which", "true", "false") or (
        name == "git" and argv[1:2] in (["status"], ["check-ignore"], ["ls-files"], ["log"], ["rev-parse"])
    )
    if not safe_for_names:
        for a in argv[1:]:
            if env_file_word(a):
                deny("env files are never opened, copied or listed by agents or the main session (the owner fills .env; .env.example is fine)")
            if SECRET_PATH.search(pathkey(a)):
                deny("credential and key folders (.ssh, .aws, .config/gh, ...) are not read or copied in the session")
        if name in READ_ENV_CMDS and any(w.expand or w.subst for w in words[1:]):
            raise Unsure("a file reader whose arguments come from a variable or substitution")
    if name == "ps" and any(re.fullmatch(r"-?[aeuxwf]*e[aeuxwf]*", a) and not a.startswith("-") for a in argv[1:]):
        deny("ps with the BSD e flag prints environments")
    if name in ("declare", "typeset", "export", "readonly") and any(re.fullmatch(r"-[a-zA-Z]*[xp][a-zA-Z]*", a) for a in argv[1:]):
        deny("printing exported variables is not allowed (it can hold secrets)")
    if name == "docker" and (
        (argv[1:3] in (["compose", "down"], ["compose-down"]) and any(a in ("-v", "--volumes") for a in argv))
        or argv[1:3] in (["volume", "rm"], ["volume", "prune"], ["system", "prune"])
    ):
        deny("deleting Docker volumes needs the owner's yes")
    if name == "grep" and any(re.fullmatch(r"-[A-Za-z]*[rR][A-Za-z]*", a) or a == "--recursive" for a in argv[1:]):
        targets = [a for a in argv[1:] if not a.startswith("-")][1:]
        if not targets or any(os.path.normpath(a) in (".", "..", "/") or os.path.abspath(os.path.join(cwd, a)) == os.path.abspath(cwd) for a in targets):
            deny("grep -r over the whole folder could read .env; name a sub-folder or use rg")
    if name == "rg" and any(a in ("-u", "-uu", "-uuu", "--no-ignore", "--hidden", "--no-ignore-vcs", "-.") for a in argv[1:]):
        deny("rg options that search ignored or hidden files could read .env")
    if name == "yarn" and len(argv) > 1:
        rest = argv[1:]
        inner = rest[1:] if rest[0] in ("run", "exec", "dlx") else rest
        if inner and inner[0] in ("git", "gh", "supabase", "vercel", "docker", "bash", "sh"):
            analyze_string(agent, " ".join(shlex.quote(a) for a in inner), cwd, depth + 1)
    if len(argv) == 1 and name in ("git", "gh", "supabase", "docker", "pnpm", "npm", "npx") and (
        seg.piped_in or seg.herestrings or seg.hds or any(op in ("<", "<<<") for op, _ in seg.redirs)
    ):
        raise Unsure("a subcommand may arrive on standard input")
    for w in words:
        if w.expand and re.search(r"\$\{?\w*(TOKEN|SECRET|PASSW|API_?KEY|PRIVATE|CREDENTIAL|DATABASE|_URL|_KEY|SERVICE_ROLE|ACCESS)", w.text, re.I):
            deny("secrets in environment variables are not read in the session")
    if name == "printenv" or (name in ("set",) and len(argv) == 1) or (name in ("export", "declare", "typeset") and (len(argv) == 1 or "-p" in argv)):
        deny("printing the environment is not allowed (it can hold secrets)")
    if name in ("curl", "wget"):
        if any(re.fullmatch(r"-[A-Za-z]*[XdFT]", a) or a.startswith(("--request", "--data", "--form", "--upload", "--post", "--json", "--method", "--body")) for a in argv[1:]):
            deny("curl and wget may not send data or change requests (no POST, PUT, uploads)")
        if any("api.github.com" in a for a in argv[1:]):
            deny("the GitHub API is used only through gh")
        if agent and any(PROTECTED.search(k) or ENV_FILE.search(k.rstrip("/")) for a in argv[1:] if not a.startswith("-") for k in pathkeys(a.split("=", 1)[-1])):
            deny("curl and wget may not write into protected or env files")
    if name == "eval":
        if any(w.expand or w.subst for w in words[1:]):
            raise Unsure("eval with variables")
        analyze_string(agent, " ".join(argv[1:]), cwd, depth + 1, ctx)
        return
    if name in SHELLS:
        script = None
        k = 1
        while k < len(argv):
            a = argv[k]
            if re.fullmatch(r"-[A-Za-z]+", a) and "c" in a[1:]:
                if k + 1 >= len(argv) or words[k + 1].expand or words[k + 1].subst:
                    raise Unsure("shell -c with a variable or no script")
                script = argv[k + 1]
                break
            k += 1
        if script is not None:
            analyze_string(agent, script, cwd, depth + 1, ctx)
            return
        if any(w.subst for w in words[1:]):
            raise Unsure("a shell reading its script from a substitution")
        if any(op in ("<&", "<<<") for op, _ in seg.redirs):
            raise Unsure("a shell reading commands from a file descriptor")
        if seg.hds:
            for h in seg.hds:
                analyze_string(agent, ctx["heredocs"][h]["body"], cwd, depth + 1, ctx)
            return
        if seg.herestrings:
            for hs in seg.herestrings:
                if hs is None or hs.expand or hs.subst:
                    raise Unsure("here-string into a shell with variables")
                analyze_string(agent, hs.text, cwd, depth + 1, ctx)
            return
        if any(not a.startswith("-") for a in argv[1:]):
            if agent == "shipper":
                deny("shipper does not run scripts")
            return  # a script file (piped input is then data): contents are not analysed (documented limit)
        if seg.piped_in:
            raise Unsure("a shell reading commands from a pipe")
        return
    if name in INTERPRETERS:
        code = []
        consumed = set()
        for k, a in enumerate(argv[1:], 1):
            if a in ("-c", "-e", "-p", "--eval", "--print", "-E") and k + 1 < len(argv):
                code.append(argv[k + 1])
                consumed.add(k + 1)
        has_script = any(k not in consumed and not a.startswith("-") for k, a in enumerate(argv) if k >= 1)
        for h in seg.hds:
            code.append(ctx["heredocs"][h]["body"])
        for hs in seg.herestrings:
            if hs is not None:
                code.append(hs.text)
        if seg.piped_in and not code and not has_script:
            raise Unsure("interpreter reading code from a pipe")
        for c in code:
            scan_code(c, agent)
        return
    # heredocs and here-strings feeding something that is neither data nor a known interpreter
    if (seg.hds or seg.herestrings) and name not in DATA_READERS:
        raise Unsure(f"heredoc into {name}")
    if name in ("source", "."):
        if any(w.subst for w in words[1:]):
            raise Unsure("source reading from a substitution")
        if agent == "shipper":
            deny("shipper does not source scripts")
    if name in ("npx", "pnpx", "bunx", "pnpm", "npm", "yarn", "bun"):
        rest = argv[1:]
        inner = None
        if name in ("npx", "pnpx", "bunx"):
            j = 0
            while j < len(rest) and rest[j].startswith("-"):
                j += 2 if rest[j] in ("-p", "--package") else 1
            inner = rest[j:]
        else:
            for j, a in enumerate(rest):
                if a in ("exec", "dlx", "x"):
                    inner = rest[j + 1 :]
                    while inner and inner[0].startswith("-"):
                        inner = inner[2:] if inner[0] in ("-p", "--package") else inner[1:]
                    break
        if any(a in ("-c", "--call", "--shell-mode") for a in rest):
            raise Unsure("a package runner executing a shell string")
        if inner:
            analyze_string(agent, " ".join(shlex.quote(a) for a in inner), cwd, depth + 1)
    if name == "find":
        for j, a in enumerate(argv):
            if a in ("-exec", "-execdir", "-ok", "-okdir"):
                inner = []
                for b in argv[j + 1 :]:
                    if b in (";", "+"):
                        break
                    inner.append(b)
                if inner:
                    analyze_string(agent, " ".join(shlex.quote(b) for b in inner), cwd, depth + 1)
    if name == "git":
        check_git(agent, argv, words, cwd, ctx)
    elif name == "gh":
        check_gh(agent, argv)
    elif name in DEPLOY_TOOLS:
        deny("deploying or creating cloud resources needs the owner's explicit yes")
    elif name == "supabase":
        if not all(a in ("--version", "-v", "--help", "-h", "help") for a in argv[1:]) or len(argv) == 1:
            deny("supabase CLI commands can change a cloud project; the owner does that")
    elif name == "expo" and argv[1:2] in (["publish"], ["upload"], ["login"], ["logout"]):
        deny("expo publish, upload and account commands need the owner's yes")
    elif name == "eas":
        if not (len(argv) >= 2 and argv[1] == "whoami") and not (argv[1:2] == ["build"] and "--local" in argv):
            deny("eas commands other than whoami and local builds need the owner's yes")
    elif name == "docker" and argv[1:2] in (["push"], ["login"], ["logout"], ["trust"]):
        deny("docker push and login are not allowed")
    elif name in ("npm", "pnpm", "yarn") and argv[1:2] and argv[1] in ("publish", "login", "adduser", "token", "owner", "deprecate", "unpublish"):
        deny("publishing or logging in to a package registry is not allowed")
    elif name in ("npx", "pnpx", "bunx", "pnpm", "npm", "yarn") and re.search(r"\bskills\b", " ".join(argv)) and re.search(r"\b(add|install|remove|update|init)\b", " ".join(argv)):
        deny("installing or changing agent skills needs the owner's approval")
    elif name == "rm":
        recursive = any(re.fullmatch(r"-[A-Za-z]*[rR][A-Za-z]*", a) or a == "--recursive" for a in argv[1:])
        targets = [a for a in argv[1:] if not a.startswith("-")]
        if recursive and any(t in ("/", "~", ".", "..", "*", ".git", "/Users", "$HOME") or t.rstrip("/") in (os.path.expanduser("~"), "") or t.endswith("/.git") for t in targets):
            deny("recursive delete of a dangerous path")
    if agent == "builder" and name == "gh":
        deny("builder does not use gh")
    if agent == "tester" and not in_scratch(os.path.abspath(cwd)):
        # in the real repository the tester only reads and runs checks; in a throwaway worktree it may format and install
        if any(a in ("--write", "--fix", "-w") for a in argv[1:]) or (
            name in ("pnpm", "npm", "yarn") and any(a in ("add", "remove", "rm", "update", "up", "upgrade", "patch", "format", "fmt") for a in argv[1:3])
        ):
            deny("tester may not rewrite files with --write, --fix or package changes in the real repository; use a scratch worktree")
    if agent == "tester":
        if name == "sed" and any(re.fullmatch(r"-[A-Za-z]*i[A-Za-z]*", a) or a.startswith("-i") or a == "--in-place" for a in argv[1:]):
            deny("tester may not rewrite files with sed -i")
        if name == "perl" and any(re.fullmatch(r"-[A-Za-z]*i[A-Za-z]*", a) for a in argv[1:]):
            deny("tester may not rewrite files with perl -i")
        if name in ("tee", "patch", "truncate", "dd", "install"):
            deny(f"tester may not write files with {name}")
        if name == "git" and argv[1:2] in (["apply"], ["restore"]):
            deny("tester may not rewrite files with git apply or restore")
        if name == "git" and argv[1:2] == ["checkout"] and "--" in argv:
            deny("tester may not rewrite files with git checkout --")
    for op, target in seg.redirs:
        if op not in (">", ">>", ">|", "&>") or target is None or not agent:
            continue
        t = target.text
        if (target.expand or target.subst) and agent == "tester":
            raise Unsure("redirect target from a variable")
        keys = pathkeys(t)
        if any(PROTECTED.search(k) and not (agent == "tester" and EVIDENCE.search(k)) for k in keys):
            deny(f"agents may not redirect output into guardrail, skill, CI, MCP, git or evidence files: {t}")
        if agent == "tester" and t != "/dev/null":
            if not (any(TEST_PATH.search(k) for k in keys) or in_scratch(os.path.abspath(os.path.join(cwd, t)))):
                deny(f"tester may not redirect output into {t}")


READ_ENV_EXTRA = None
WRITERS = {
    "cp", "mv", "rm", "ed", "ex", "vi", "vim", "nano", "chmod", "chown", "chgrp", "ln", "dd", "install", "touch", "patch",
    "tee", "truncate", "rsync", "mkdir", "rmdir", "unlink", "shred", "sponge", "mkfifo", "tar", "unzip", "zip", "cpio",
    "xattr", "chflags", "ditto",
}
RUN_OK = {".claude/hooks/test-blocks.sh", ".claude/hooks/guard.py"}


def is_writer(name, argv):
    args = argv[1:]
    if name in WRITERS:
        return True
    if name == "sed":
        return any(re.fullmatch(r"-[A-Za-z]*i[A-Za-z]*", a) or a.startswith("-i") or a == "--in-place" for a in args)
    if name in ("awk", "gawk"):
        return any(a == "-i" or a.startswith("-i") or a == "--inplace" for a in args)
    if name == "perl":
        return any(re.fullmatch(r"-[A-Za-z]*i[A-Za-z]*", a) for a in args)
    if name == "find":
        return any(a in ("-delete", "-fprint", "-fprintf", "-fls") for a in args)
    return False


def check_writes(agent, name, argv, cwd):
    """Agents may not change guardrail files (builder, tester) or product files (tester) through shell tools."""
    if agent == "shipper":
        return
    if not is_writer(name, argv):
        return
    if name == "ln" and agent == "builder":
        deny("builder does not create links (a link into a protected folder is a way around the guard)")
    paths = [a.split("=", 1)[1] if "=" in a and not a.startswith("/") else a for a in argv[1:] if not a.startswith("-")]
    if name in ("cp", "install", "rsync", "ditto") and paths:
        paths = paths[-1:]  # the others are only read
    for a in paths:
        keys = pathkeys(a)
        if any(PROTECTED.search(k) and not (agent == "tester" and EVIDENCE.search(k)) for k in keys):
            deny(f"{agent} may not change guardrail, skill, CI, MCP, git or evidence files with {name}: {a}")
        if agent == "tester" and a != "/dev/null":
            absolute = os.path.abspath(os.path.join(cwd, a))
            if not (any(TEST_PATH.search(k) for k in keys) or in_scratch(absolute)):
                deny(f"tester may not change product files with {name}: {a}")


MENTION = re.compile(r"\.claude/(hooks|agents|skills|settings|evidence)|\.githooks|\.github/|\.mcp\.json|\.git/(config|hooks)|\.(zshrc|bashrc|zprofile)", re.I)
READONLY_CMDS = {
    "cat", "ls", "grep", "rg", "head", "tail", "wc", "diff", "jq", "shasum", "sha256sum", "stat", "file", "less", "more", "cmp",
    "tree", "du", "echo", "printf", "test", "[", "sort", "uniq", "cut", "tr", "nl", "od", "xxd", "strings", "realpath",
    "basename", "dirname", "sed", "find", "which", "type", "bat", "column", "comm", "md5", "true", "false",
}
GIT_MENTION_OK = {"status", "log", "diff", "show", "ls-files", "blame", "grep", "rev-parse", "add", "commit", "check-ignore", "cat-file", "ls-tree"}


def check_mentions(agent, name, argv):
    """A command that is not plainly read-only and names a protected path is refused (covers awk and wget writes)."""
    if agent not in ("builder", "tester") or name in READONLY_CMDS:
        return
    if name == "git" and next((a for a in argv[1:] if not a.startswith("-")), "") in GIT_MENTION_OK:
        return
    if (name in SHELLS or name in ("python", "python3")) and all(
        a.startswith("-") or os.path.normpath(a) in RUN_OK or a.endswith(tuple("/" + r for r in RUN_OK)) for a in argv[1:]
    ):
        return
    for a in argv[1:]:
        for m in MENTION.finditer(a):
            if agent == "tester" and m.group(0).lower().endswith("/evidence"):
                continue
            deny(f"{name} names a protected path ({m.group(0)}); only plain read-only commands may")


DOCKER_DENY_FLAGS = ("--privileged", "--pid=host", "--cap-add", "--device", "--security-opt", "--userns=host", "--ipc=host", "--uts=host", "--net=host", "--network=host")


def _mount_specs(rest):
    out = []
    i = 0
    while i < len(rest):
        a = rest[i]
        if a in ("-v", "--volume") and i + 1 < len(rest):
            out.append(("v", rest[i + 1]))
            i += 2
            continue
        if a == "--mount" and i + 1 < len(rest):
            out.append(("m", rest[i + 1]))
            i += 2
            continue
        if a.startswith("--volume="):
            out.append(("v", a.split("=", 1)[1]))
        elif a.startswith("--mount="):
            out.append(("m", a.split("=", 1)[1]))
        elif a.startswith("-v") and not a.startswith("--") and len(a) > 2:
            out.append(("v", a[2:]))
        i += 1
    return out


def check_docker(argv, cwd):
    """A writable bind mount must not expose the repository, its guard files, .git, the home folder or key folders."""
    rest = argv[1:]
    if any(a == f or a.startswith(f + "=") for a in rest for f in DOCKER_DENY_FLAGS):
        deny("docker options that give the container host access (--privileged, --pid=host, --cap-add, --device, ...) are not allowed")
    for kind, spec in _mount_specs(rest):
        if kind == "v":
            parts = spec.split(":")
            src = parts[0]
            opts = parts[2] if len(parts) > 2 else ""
            writable = not ({"ro", "readonly"} & set(opts.split(",")))
        else:
            kv, flags = {}, set()
            for item in spec.split(","):
                if "=" in item:
                    k, v = item.split("=", 1)
                    kv[k.strip()] = v.strip()
                else:
                    flags.add(item.strip())
            if kv.get("type", "volume") != "bind":
                continue
            src = kv.get("source") or kv.get("src") or ""
            writable = not (flags & {"readonly", "ro"} or kv.get("readonly") in ("true", "1") or kv.get("ro") in ("true", "1"))
        if not writable or not src:
            continue
        src = src.replace("${PWD}", cwd).replace("$PWD", cwd)
        if not re.match(r"^[/.~$]", src) and "\0" not in src:
            continue  # a named volume
        if "\0" in src or "$" in src.replace("${HOME}", "").replace("$HOME", ""):
            deny("a writable bind mount whose source cannot be resolved is not allowed; mount read-only (:ro) or name a plain path")
        real = os.path.realpath(os.path.join(cwd, expand_home(src)))
        roots = [HOME, GUARD_ROOT, repo_root_of(os.path.realpath(cwd))]
        exposed = real == "/" or any(r and (real == r or r.startswith(real.rstrip("/") + "/")) for r in roots)
        if exposed or PROTECTED.search(pathkey(real)) or SECRET_PATH.search(pathkey(real)):
            deny("a writable bind mount that exposes the repository, its guard files, .git or the home folder is not allowed; use :ro")


def unwrap(words):
    """Strip env assignments, reserved words and wrapper commands. Return the real words or None."""
    ws = list(words)
    changed = True
    while ws and changed:
        changed = False
        t = ws[0].text
        if t in SKIP_WORDS:
            return None
        if t in KEEP_WORDS:
            ws.pop(0)
            changed = True
            continue
        if t == "function":
            ws.pop(0)
            if ws:
                ws.pop(0)  # the function name; its body follows in the same or the next segments
            changed = True
            continue
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", t):
            ws.pop(0)
            changed = True
            continue
        name = clean_cmd_name(t)
        if name == "env":
            ws.pop(0)
            while ws and (ws[0].text.startswith("-") or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", ws[0].text)):
                opt = ws.pop(0).text
                if opt in ("-u", "--unset", "-C", "--chdir", "-S", "--split-string"):
                    if opt in ("-S", "--split-string"):
                        raise Unsure("env -S")
                    if ws:
                        ws.pop(0)
            changed = True
        elif name in ("command", "builtin", "exec", "nohup", "stdbuf", "setsid", "time", "nice", "ionice", "timeout", "caffeinate", "busybox", "toybox", "watch", "unbuffer", "chronic", "coproc", "xcrun"):
            ws.pop(0)
            if name == "command" and ws and ws[0].text in ("-v", "-V"):
                return None
            while ws and ws[0].text.startswith("-"):
                opt = ws.pop(0).text
                if opt in WRAPPER_VALUE_OPTS.get(name, ()) and ws:
                    ws.pop(0)
            if name == "timeout" and ws:
                ws.pop(0)  # duration
            if name == "nice" and ws and ws[0].text.lstrip("-+").isdigit():
                ws.pop(0)
            changed = True
        elif name == "xargs":
            ws.pop(0)
            while ws and ws[0].text.startswith("-"):
                opt = ws.pop(0).text
                if opt in ("-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a") and ws:
                    ws.pop(0)
            changed = True
    if ws and re.match(r"^[-\d]", ws[0].text):
        raise Unsure("a wrapper option the parser does not understand")
    return ws or None


def analyze_string(agent, cmd, cwd, depth, parent_ctx=None):
    if depth > 6:
        raise Unsure("commands nested too deeply")
    toks, substs, heredocs = tokenize(cmd)
    ctx = {"heredocs": heredocs}
    for inner in substs:
        analyze_string(agent, inner, cwd, depth + 1)
    segs = segments(toks)
    if agent == "shipper" and depth == 0:
        if len(segs) != 1 or substs or segs[0].redirs or segs[0].hds or segs[0].herestrings:
            deny("shipper commands cannot be chained, redirected or use substitutions")
    for seg in segs:
        for h in seg.hds:
            body = heredocs[h]["body"]
            if not heredocs[h]["quoted"] and re.search(r"\$\(|`", body):
                # unquoted heredoc bodies expand substitutions
                for m in re.finditer(r"\$\(([^()]*)\)|`([^`]*)`", body):
                    analyze_string(agent, m.group(1) or m.group(2), cwd, depth + 1)
        for op, target in seg.redirs:
            if op in ("<", "<&") and target is not None:
                if target.subst or (op == "<&" and not target.text.lstrip("-").isdigit()):
                    raise Unsure("input redirected from a substitution")
                if env_file_word(target.text) or SECRET_PATH.search(pathkey(target.text)):
                    deny("reading .env files or credential folders is not allowed")
        for w in seg.words:
            m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)=.*", w.text)
            if not m:
                break
            if re.match(r"(GIT_(AUTHOR|COMMITTER|CONFIG|SSH|EXEC|DIR|ASKPASS|PAGER|EDITOR|SEQUENCE|WORK_TREE)|EDITOR$|VISUAL$|PAGER$|LD_|DYLD_|BASH_ENV$|ENV$|PATH$|SHELL$)", m.group(1)):
                deny(f"setting {m.group(1)} in a command is not allowed (it can change identities or run programs)")
        words = unwrap(seg.words)
        if not words:
            if any(clean_cmd_name(w.text) in ("env", "printenv", "set", "export", "declare", "typeset", "readonly") for w in seg.words):
                deny("printing the environment is not allowed (it can hold secrets)")
            continue
        argv = [w.text for w in words]
        check_simple(agent, argv, words, seg, cwd, depth, ctx)
        if agent == "shipper" and depth == 0:
            shipper_whitelist(argv)


def shipper_whitelist(argv):
    name = clean_cmd_name(argv[0])
    if name == "git" and len(argv) >= 2 and argv[1] in SHIPPER_GIT_READ | {"push"}:
        return
    if name == "git" and argv[1:3] == ["remote", "-v"]:
        return
    if name == "git" and argv[1:3] == ["branch", "--show-current"]:
        return
    if name == "gh":
        return
    if name in ("ls",) or (name == "cat" and len(argv) == 2 and not ENV_FILE.search(argv[1])):
        return
    if name == "jq" and len(argv) == 3 and re.fullmatch(r"\.claude/evidence/[0-9a-f]{7,40}\.json", argv[2]):
        return
    deny("shipper may only run read-only git, git push of the feature branch, and gh pr create or view")


# --------------------------------------------------------------------------------------
# Files and MCP
# --------------------------------------------------------------------------------------
def check_file(agent, path):
    p = path.replace("\\", "/")
    keys = pathkeys(p)
    if any(ENV_FILE.search(c) for c in brace_expand(p)) or any(ENV_FILE.search(k.rstrip("/")) for k in keys):
        deny("editing .env files is not allowed; the owner fills credentials")
    if agent is None:
        return
    if agent == "shipper":
        deny("shipper never edits files")
    if any(PROTECTED.search(k) and not (agent == "tester" and EVIDENCE.search(k)) for k in keys):
        deny(f"{agent} may not edit guardrail, skill, CI, MCP config, git internals or evidence files: {path} (protected folders win over test-folder names)")
    if agent == "tester":
        if not any(TEST_PATH.search(k) for k in keys):
            deny(f"tester may only edit test files, evals, verified/ models or evidence, not {path}")
        return
    if agent == "builder":
        return
    deny(f"unknown agent {agent}")

MCP_READ = re.compile(r"(^|[_-])(get|list|search|read|query|fetch|describe|find|view|check|resolve|docs|snapshot|screenshot|status|info|show|inspect|logs|count|diff|compare)([_-]|$)", re.I)
MCP_WRITE = re.compile(
    r"(create|update|delete|remove|write|push|merge|deploy|apply|execute|run|set|add|edit|close|reopen|assign|approve|submit|cancel|pause|restore|reset|rebase|fork|enable|disable|upload|send|post|commit|branch|migrate|drop|truncate|insert|dismiss|request|lock|unlock|transfer|rename|publish|invite|revoke|grant|confirm|install|trigger|dispatch|rerun|comment|review)",
    re.I,
)
# Playwright MCP (Microsoft) drives a local browser. Its docs say it is not a security boundary and that
# browser_run_code_unsafe is RCE-equivalent, so only an explicit list of everyday page actions is allowed.
PLAYWRIGHT_ALLOWED = {
    "browser_navigate", "browser_navigate_back", "browser_snapshot", "browser_take_screenshot", "browser_click",
    "browser_hover", "browser_type", "browser_fill_form", "browser_select_option", "browser_press_key",
    "browser_wait_for", "browser_tabs", "browser_console_messages", "browser_network_requests", "browser_resize",
    "browser_close", "browser_handle_dialog", "browser_find", "browser_generate_locator",
    "browser_verify_element_visible", "browser_verify_list_visible", "browser_verify_text_visible", "browser_verify_value",
}


def check_mcp(agent, tool):
    parts = tool.split("__")
    server = parts[1] if len(parts) > 1 else ""
    action = "__".join(parts[2:]) if len(parts) > 2 else ""
    if agent == "shipper":
        deny("shipper does not use MCP tools")
    if server == "playwright":
        if action not in PLAYWRIGHT_ALLOWED:
            deny(f"Playwright tool {action} is not on the allowed list (no arbitrary code, cookies, storage, uploads or routing)")
        return
    if MCP_WRITE.search(action):
        deny(f"MCP write action {tool} is not allowed; writes, pushes and merges are done by the owner")
    if not MCP_READ.search(action):
        deny(f"MCP tool {tool} is not recognised as read-only")


def check_read(agent, tool, inp):
    """Read, Grep and Glob must not open env files (credentials never appear in the session)."""
    for key in ("file_path", "path", "glob", "pattern" if tool == "Glob" else "file_path"):
        v = inp.get(key)
        if isinstance(v, str) and v and env_glob_tool(v):
            deny(f"{tool} may not touch .env files (the owner fills credentials; .env.example is fine)")
        if isinstance(v, str) and v and SECRET_PATH.search(pathkey(v)):
            deny(f"{tool} may not read credential or key folders such as .ssh, .aws, .config/gh")


KNOWN_SAFE_TOOLS = {
    "Agent", "Task", "TodoWrite", "WebFetch", "WebSearch", "ToolSearch", "SendMessage", "Skill", "AskUserQuestion", "ScheduleWakeup",
    "EnterPlanMode", "ExitPlanMode", "EnterWorktree", "ExitWorktree", "Monitor", "TaskStop", "TaskOutput", "TaskCreate", "TaskGet",
    "TaskList", "TaskUpdate", "ListAgents", "CronCreate", "CronDelete", "CronList", "PushNotification", "EndConversation",
    "SubagentHandback", "ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool", "McpTaskCheck", "RemoteTrigger",
    "SavePlugin", "SendToProject", "SendToProjectContext", "ReportFindings",
}
PATH_KEYS = ("file_path", "notebook_path", "path", "filepath", "filename", "file", "paths", "destination", "target", "edits")


def main():
    global CWD
    try:
        data = json.load(sys.stdin)
    except Exception:
        sys.exit(2)
    agent = data.get("agent_type") or None
    if agent not in (None, "builder", "tester", "shipper"):
        agent = "builder"  # an agent we do not know: apply the builder's restrictions
    tool = data.get("tool_name", "")
    inp = data.get("tool_input") or {}
    cwd = data.get("cwd") or os.getcwd()
    CWD = cwd
    try:
        if tool == "Bash":
            analyze_string(agent, inp.get("command", ""), cwd, 0)
        elif tool in ("Edit", "Write", "NotebookEdit", "MultiEdit"):
            check_file(agent, inp.get("file_path") or inp.get("notebook_path") or "")
        elif tool in ("Read", "Grep", "Glob"):
            check_read(agent, tool, inp)
        elif tool.startswith("mcp__"):
            check_mcp(agent, tool)
        elif tool in KNOWN_SAFE_TOOLS:
            pass
        elif any(k in inp for k in PATH_KEYS):
            # a tool this guard does not know that carries file paths: it may write, so agents may not use it
            if agent:
                deny(f"unknown tool {tool} that carries file paths is not allowed for agents (unknown write tools are blocked)")
            for k in PATH_KEYS:
                v = inp.get(k)
                if isinstance(v, str) and v:
                    check_file(None, v)
    except Unsure as e:
        deny(f"could not safely understand this command ({e}). Rewrite it more simply.")
    except SystemExit:
        raise
    except Exception as e:
        deny(f"guard error ({type(e).__name__}: {e}); blocked because it is unsure")
    sys.exit(0)

main()
