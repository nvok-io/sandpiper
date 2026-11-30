# Project memory

Durable, repo-scoped lessons for future coding sessions. Keep this short. Use canonical docs for
full procedures and rationale.

## Team decisions and conventions

<!-- Format: [Scope] Do X instead of Y. Reason: Z. Source: path or PR. -->

- [Git workflow] Branch from and target `main`; never create or target a `staging` branch. Reason:
  decided 2026-11-29 that this repo has no `staging`. The `staging` in the README (the `baseBranch`
  default, "Migrate to staging") describes the target projects Sandpiper runs against, not this
  repo's own branches. Source: `AGENTS.md` Ground rules.

## Verified gotchas

<!-- Format: [Scope] When X happens, check Y first. Source: path or check. -->

- [Build] When `pnpm check` leaves `bin/sandpiper.mjs` modified, check the embedded version first.
  `pnpm release` bumps `package.json` after the last build, so the tracked bundle carries the
  previous version until a source change rebuilds it (it said 1.1.8 at `v1.1.9` until #21). Keep a
  version-only diff out of unrelated PRs. PRs that change `src/` commit the rebuilt bundle, and
  `publish.yml` rebuilds from the tag either way. Source: commits `1cdb206`, `eb38cc1`, `0dd29f8`,
  `26a7cbb`.
- [Tests] When a test needs a path that cannot be read, inject the errno with the one-shot controls
  in `test/coverage-fs.test.ts` instead of `chmod 000`. Root ignores mode bits, and Claude Code
  cloud sessions run as root, so `chmod` tests pass in CI but fail there. Source:
  `test/coverage-fs.test.ts` ("paths the operating system refuses to read").
