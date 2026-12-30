# 0002 Toolchain and version pins

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

Greenfield TypeScript monorepo. Versions were read from the npm registry and engine fields on 2026-12-29. Registry data is evidence of what exists, not of compatibility, so each package is re-checked at the phase that first uses it.

## Options

- Newest of everything.
- Newest versions that the rest of the toolchain supports.

## Decision

Installed now (exact pins, no ranges): Node 24.24.0 (LTS, local copy under `.tools/`), pnpm 12.31.0, TypeScript 6.0.3, turbo 2.11.18, eslint 10.17.0, typescript-eslint 8.79.0, vitest 5.1.2, prettier 3.10.3, `@types/node` 24.19.5.

- TypeScript 7.1.2 is published but typescript-eslint 8.79.0 declares support for `>=4.8.4 <6.1.0`, so we stay on 6.0.3 until that changes.
- Node 26.15.1 (Lithium) is the newest LTS and Node 24 is the previous LTS. We use 24 for ecosystem safety. Moving to 26 is a later ADR.
- vitest 5 needs Node `^22.12 || ^24 || >=26` and pg-boss 12 needs Node `>=22.12`, so Node 20 (the machine default) is not used.
  Planned, not installed yet (registry versions seen): Next 16.5.3, Express 5.3.0, React 19.3.1, Expo 58.1.5, React Native 0.89.1, Zod 4.6.7, pg-boss 12.43.0, drizzle-orm 0.45.4, better-auth 1.7.32, pg 8.23.1, fast-check 5.0.1, Playwright 1.66.1.

## Consequences

- `.nvmrc` and `engines` pin Node 24. CI uses the same.
- Any later upgrade is a PR that runs the full check. Dependabot or a monthly manual review is a Phase 8 task.
