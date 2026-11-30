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

- [Tests] When schema tests fail locally with `The schema file must stay inside the project.`, check
  whether `$TMPDIR` is a symlinked path (macOS `/tmp` is). `readSchemaFile` resolves the schema file
  with `realpath` but not the root, and the harness passes the unresolved temp path as `cwd`. Run
  `TMPDIR="$(cd "$TMPDIR" && pwd -P)" pnpm check`. Linux CI is unaffected. Source: `src/schema.ts`
  `readSchemaFile`, reproduced 2026-11-29 (16 failures, all pass with the resolved path).
- [Build] When `pnpm check` leaves `bin/sandpiper.mjs` modified, check the embedded version first.
  `pnpm release` bumps `package.json` after the last build, so the tracked bundle carries the
  previous version (1.1.8 at `v1.1.9`). Keep that one-line diff out of unrelated PRs; `publish.yml`
  rebuilds from the tag. Source: commit `1cdb206`.
