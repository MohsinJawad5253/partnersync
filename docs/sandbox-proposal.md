# Proposal: Claude Code sandbox and permission rules (not applied)

Status: proposal for the owner to read. **Nothing in this file is applied.** Written 2026-12-30 from Claude Code's official pages (`code.claude.com/docs/en/sandboxing`, `sandbox-setup`, `sandbox-reference`, `permissions`, `settings`). Nothing here was tested: applying it would change the session that is working on this repository, and you asked to see it first (ADR 0023).

## What the docs say it is

- "Bash sandboxing isn't a security boundary. Anyone who can choose the commands Claude runs ... can get around it. One way is to have Claude rerun a command outside the sandbox." It is an extra layer, like the guard, and is described that way here. To limit what Claude Code itself can reach, the docs recommend a container or virtual machine.
- It covers commands from Bash, PowerShell and Monitor, and the programs they start. **Subagents use the same sandbox.** It does **not** cover the built-in Read, Edit, Write, Grep, Glob, WebFetch and WebSearch tools, hooks, or local MCP servers. On macOS it needs nothing installed.
- "Claude Code merges paths and domains from sandbox settings and from permission rules": `Edit(path)` allow and deny rules become sandbox write rules, and `Read(path)` deny rules become sandbox read denials. Only deny rules are merged, not ask rules.
- The sandbox hides common credential locations from sandboxed commands by default (SSH, AWS, Google Cloud, Azure, Okta, Vault, Terraform, GnuPG, Claude Code token files).
- Whether subagents inherit the permission rules of the project settings: **not stated** in the pages read.

## Proposed settings

### 1. User settings, `~/.claude/settings.json` (credential locations; keeps your username out of the public repository)

```json
{
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "filesystem": {
      "denyRead": [
        "~/.config/gh",
        "~/.npmrc",
        "~/.netrc",
        "~/.git-credentials",
        "~/.docker/config.json",
        "~/.kube",
        "~/Library/Keychains",
        "~/.expo",
        "~/.supabase",
        "~/.vercel",
        "~/.pgpass",
        "~/partnersync-secrets",
        "~/Developer/partnersync-private"
      ]
    }
  },
  "permissions": {
    "deny": [
      "Read(~/.ssh/**)",
      "Read(~/.aws/**)",
      "Read(~/.gnupg/**)",
      "Read(~/.config/gh/**)",
      "Read(~/.npmrc)",
      "Read(~/.netrc)",
      "Read(~/.git-credentials)",
      "Read(~/.docker/config.json)",
      "Read(~/.kube/**)",
      "Read(~/Library/Keychains/**)",
      "Read(~/.expo/**)",
      "Read(~/.supabase/**)",
      "Read(~/.vercel/**)",
      "Read(~/.pgpass)",
      "Read(~/partnersync-secrets/**)",
      "Read(~/Developer/partnersync-private/**)"
    ]
  }
}
```

- `denyRead` covers commands in the sandbox. The `Read(...)` deny rules cover the Read tool, and the docs say they are applied on a best-effort basis to Grep and Glob. A `Read` deny also blocks Edit and Write on the same path.
- `~/partnersync-secrets` is where the hosted-secrets file lives (`docs/supabase-proof.md`). `~/Developer/partnersync-private` holds the private context file and the pre-rewrite backup.
- `allowUnsandboxedCommands: false` is the documented key that stops Claude retrying a blocked command outside the sandbox. Its default is not stated in the pages read.
- Risk: `gh` reads `~/.config/gh`. The shipper session uses `GH_TOKEN`, which should not need that folder, but if `gh` fails, remove that one entry for that session.

### 2. Project settings, `.claude/settings.json` (additions to the existing hook and deny rules)

```json
{
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "excludedCommands": ["docker *"],
    "filesystem": {
      "denyWrite": [
        ".claude/hooks",
        ".claude/agents",
        ".claude/skills",
        ".claude/settings.json",
        ".githooks",
        ".github",
        ".git/hooks",
        ".mcp.json",
        "CLAUDE.md"
      ]
    }
  },
  "permissions": {
    "ask": [
      "Edit(/.claude/hooks/**)",
      "Edit(/.claude/agents/**)",
      "Edit(/.claude/skills/**)",
      "Edit(/.claude/settings*.json)",
      "Edit(/.githooks/**)",
      "Edit(/.github/**)",
      "Edit(/.mcp.json)",
      "Edit(/CLAUDE.md)"
    ]
  }
}
```

- **Edit rules use `ask`, not `deny`, on purpose.** The docs say a denied tool cannot be allowed at any other level, so a deny would stop you and the main session from editing the guard, the agents and the workflow through Claude Code at all. With `ask`, every edit of those files prompts you, which is the "read those changes" control from ADR 0023. The cost: subagents may be unable to answer a prompt, so a builder or tester that tries to edit one of these files stops. That is intended. Test evidence under `.claude/evidence/` is not in the list, so the tester can still write it.
- In a rule, a single leading `/` means "relative to the settings source" (the project folder here), and `//` means the filesystem root (docs). `~/` means the home folder.
- `sandbox.filesystem.denyWrite` is the sandbox-side block for shell commands. The path form for these entries (relative to the project or absolute) is **not stated** in the sandbox pages I could read in full; the settings reference's sandbox section was cut off. Check it on apply: a sandboxed `echo x > .githooks/t` must fail with "Operation not permitted". If it does not, use absolute paths in `.claude/settings.local.json` (not committed, because they contain your username).
- `denyWrite` of `.git/hooks`, `.claude/...` and `CLAUDE.md`: the docs warn that denied writes can make some git commands fail (their example is `git config`, which writes `.git/config`) and that `git commit` fails if writes to `.git` are blocked as a whole. This proposal denies only `.git/hooks`, so `git add` and `git commit` should still work. A commit that changes `CLAUDE.md` or `.claude/agents` is a normal git write into the repository's object store, not a write to those files by a sandboxed command, so it should work. **Unverified.**
- `excludedCommands: ["docker *"]`: Docker talks to the Docker socket, which the docs do not discuss. The docs' own example of an excluded command is `docker compose *`. An excluded command runs with no sandbox limits and goes through the permission rules. This keeps Docker working and means Docker is outside the sandbox. The guard's docker-mount rules still apply.

## Expected breakage (record, do not fix)

Predicted from the docs, not observed:

- **Database drivers.** "Most database drivers ignore the proxy's environment variables ... so they fail to connect, even to hosts you allow." The local RLS proof, `pnpm test` against Postgres in later phases, and the pg-boss check may fail inside the sandbox. Run them from your own terminal, or add them to `excludedCommands` (which takes them out of the sandbox).
- **pnpm and node** installs need network access to the package registry and GitHub. The sandbox prompts for new domains; `sandbox.network.allowedDomains` can list them. Whether pnpm or node work under the sandbox is not stated.
- **git** needs to write `.git` objects and refs (allowed) and, for `git config`, `.git/config` (may fail).
- **gh** needs `api.github.com`; same domain prompt.

## How to try it (one attempt, one hour, if you approve)

1. Apply section 1 to `~/.claude/settings.json` and section 2 to `.claude/settings.local.json` (not committed) first. Move section 2 to `.claude/settings.json` only if it works.
2. Restart Claude Code. Run `pnpm install`, `pnpm check`, `git status`, `git commit` on a scratch branch, `docker compose ps`, and `node tools/check-local.mjs`. Record each as works or breaks.
3. Try three things that must fail: reading `~/partnersync-secrets/anything`, writing `.githooks/x` from a shell command, and editing `.github/workflows/ci.yml` through the Edit tool (it must prompt).
4. Anything that breaks pnpm, git or Docker is recorded here and the change is removed rather than worked around.

## What this does not do

It does not stop an agent from reading `.env` (throwaway values only), from using Read on files outside the denied list, from running interpreter code through the excluded `docker` command, or from anything the owner approves at a prompt. The controls that matter are in ADR 0023.
