# 0001 Record decisions as ADRs

- Status: accepted
- Date: 2026-12-29

## Context

Many choices (hosting, auth, verification, agent rules) will be questioned later. We need a durable, reviewable record.

## Options

- Keep decisions in chat or commit messages: lost quickly.
- A wiki: drifts from the code.
- Markdown files in the repo: versioned with the code, reviewed in pull requests.

## Decision

One file per significant decision in `decisions/NNNN-title.md` with status, context, options, decision and consequences. An accepted ADR is never rewritten. A new ADR supersedes it and the old one gets "superseded by NNNN". Only the user accepts an ADR; until then it is "proposed".

## Consequences

- Small overhead per decision. Any task that depends on a decision links the ADR in `task.md`.
