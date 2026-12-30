# 0017 Source control and branch protection

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

The owner chose a public GitHub repository because protected branches are free only on public repositories (owner's statement; GitHub's docs confirm rulesets are public-only on the Free plan, the branch-protection plan page was not read).

## Options

- Private repository: protected branches are free only on public repositories (owner's statement; see Context).
- Public repository: chosen by the owner.
- Local-only repository: no CI and no branch protection. No alternative was weighed in detail beyond this; revisit if the Consequences prove costly.

## Decision

- Public repo, default branch `main`. Work happens on feature branches and pull requests. The owner merges.
- Rules the owner sets in GitHub after the first push: pull request required, required status checks (the CI jobs), no force push, no direct push, no deletion of `main`.
- Before the first push: a scan of all files and the full history for secrets, personal data and real organisation names. The scan result and the file list go to the owner. The private context file lives outside the repo and is gitignored.
- No real MOUs, personal data or secrets are ever committed. `.env*` is ignored except `.env.example`.
- Public workflow logs are public. Secrets are GitHub Actions secrets and are never echoed.

## Consequences

- Anything committed is public forever. The scan is repeated in CI (secret scanning) and before each release.
