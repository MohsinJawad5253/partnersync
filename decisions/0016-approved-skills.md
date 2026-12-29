# 0016 Agent skills

- Status: proposed (the install decision below is the owner's; the ADR is accepted with the rest). Three skills installed from reviewed, pinned local copies; the others are not installed.
- Date: 2026-12-29

## Context

Skills were searched with the find-skills skill (`npx skills find`, plus owner-scoped searches for official publishers). For every recommended candidate the SKILL.md and all bundled files were downloaded into a scratch folder and read, and nothing was executed. Install counts are from the search results on 2026-12-29.

## Options

### Recommended (3)

1. `supabase/agent-skills@supabase-postgres-best-practices`
   - Source and publisher: Supabase (official), MIT licence, v1.1.1. 533.9K installs.
   - What it does: Postgres rules for schema design, migrations, RLS policies and their tests, indexes, connection pooling, locking, pgvector and queues.
   - Files: SKILL.md plus 35 markdown rule files. No scripts, no network calls found.
   - Why we need it: Postgres with RLS and the Supabase pooler is the core of ADR 0009, 0014 and 0020. Covers the PostgreSQL and security areas.
2. `vercel-labs/agent-skills@web-design-guidelines`
   - Source and publisher: Vercel (official). 1M installs.
   - What it does: reviews UI code against a bundled Web Interface Guidelines snapshot pinned to a commit, output as `file:line` findings.
   - Files: SKILL.md and one markdown reference. It states "Do not fetch rules from the network". No scripts.
   - Why we need it: review step for Next.js screens, including many accessibility and interaction rules.
3. `anthropics/skills@frontend-design`
   - Source and publisher: Anthropic (official). 1.3M installs.
   - What it does: guidance for deliberate visual design (typography, layout, hierarchy) instead of generic templates.
   - Files: SKILL.md and a licence file. No scripts.
   - Why we need it: UI design quality for the review screen and dashboard. Covers the UI design area.

### Considered, not recommended now

- `vercel-labs/agent-skills@vercel-react-best-practices` (1M installs): this session already has the same Vercel guidance as a plugin skill, so installing would overlap.
- `anthropics/knowledge-work-plugins@accessibility-review` (5.3K installs, Anthropic): a one-file WCAG 2.1 AA checklist. We target WCAG 2.2 AA and plan axe checks, and web-design-guidelines overlaps. Add in Phase 8 only if needed.
- `anthropics/skills@webapp-testing` (245.8K installs, Anthropic): Python Playwright scripts and a `with_server.py` helper that starts commands with `shell=True`, waits for a port, runs a command and stops the servers. It reads clean, but our end-to-end tests are TypeScript Playwright Test in the repo, so it is a mismatch.
- `anthropics/claude-plugins-official@claude-security` (4.6K installs, Anthropic): a heavy multi-agent scanner built on the Workflow tool. Claude Code already has a built-in security review. Revisit in Phase 8.
- `anthropics/knowledge-work-plugins@testing-strategy` (7.4K installs): a 1 KB file, too thin to add value.
- Express: no official-publisher skill found. A community skill (`wshobson/agents@nodejs-backend-patterns`, 53.4K) was not read, so it is not recommended.
- Expo: official `expo/skills` exists (for example `expo-dev-client` 85.8K, `expo-native-ui` 49.8K). Not read yet. Decide at the start of Phase 7.
- Playwright: `microsoft/playwright-cli@playwright-cli` (253.1K) was not read. We write tests as code, so it is not needed.

## Decision

The owner approved (2026-12-29) `supabase-postgres-best-practices` and `frontend-design`, and approved `web-design-guidelines` only if it runs from a reviewed, pinned local copy.

- `web-design-guidelines` does: it bundles `references/command.md`, pinned to upstream commit `434b7f91364665f2f733b310ec54809bf8f37937`, with SHA-256 `d246b026f4f29b5823a9cc857f9edf3d2507002e055e32040cadeaf3b38e0234` (checked on 2026-12-29), and its instructions say never to fetch rules from the network. One edit: the maintainer-only "update" section, which held a download command, was replaced by "the owner replaces the file by hand".
- The three skills were installed by copying the files read during review into `.claude/skills/`, not by running the installer, so nothing was downloaded at install time. The files were fetched on 2026-12-29 from each repository's default branch; the commit was not recorded. `.claude/skills/MANIFEST.sha256` records the hash of every installed file, which is what pins them.
- The guard blocks agents from editing `.claude/skills/` and `.agents/`. Prettier ignores them so the hashes stay stable.

## Consequences

- Installed skills live in `.claude/skills/` with a hash manifest and are reviewed in a pull request. Skills can change upstream, so updates are never automatic.
- `find-skills` was already in the repository (`.agents/skills/find-skills`, `skills-lock.json`) before this work and is not one of the three installed here. Its text tells an agent to run the skills installer. Claude Code did not list it among available skills in this session, but whether it loads `.agents/skills` is unverified. The guard blocks every skills install, update or removal command regardless.
