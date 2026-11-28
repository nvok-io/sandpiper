# Contributing

Pull requests use Conventional Commits. Each commit subject, and the pull request title, uses a type
the changelog already understands: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`.
`commit-and-tag-version` reads the commits on `main`. A squash merge keeps the pull request title,
so the title follows the same form.

All modified code must have test coverage. A behavior change ships the test in the same pull
request. The coverage job uploads lcov on that pull request.

## Node

`.nvmrc` is `v24.22.3`. `engines.node` is `>=22.13.0`. Use the `.nvmrc` version. `pnpm check` is the
gate, and CI installs Node from that file.

## pnpm

`package.json` pins `pnpm@12.23.0` (`packageManager` and `devEngines`). Install with Corepack or
that pin. Do not install this repo with npm or Yarn.

## Setup

`pnpm install` (CI uses `pnpm install --frozen-lockfile`).

## The gate

`pnpm check` runs lint (Oxlint), format check (Oxfmt), typecheck (`tsc --noEmit`),
`pnpm test:coverage`, and the tsdown build. Run it before pushing.

## Tests

`pnpm test` is `vitest run` (one shot, no watch). `pnpm test:coverage` is `vitest run --coverage`
and writes `coverage/lcov.info`. `pnpm test:watch` is the local watch loop and is not the gate.

## Running the CLI from source

`pnpm dev`, with arguments after the script name (`pnpm dev -- --help`). `pnpm build` then
`pnpm start` runs the bundle. `--help` and `--version` need neither a `package.json` in the working
directory nor a TTY. Anything else refuses to run without a TTY.

## No secrets in a pull request

No database URL, no `op://` secret, no `.env` file, no `NPM_TOKEN`, no `CODECOV_TOKEN`, no GitHub
token. `.env*` is already gitignored. Tests use a fake host such as `db.example` and a fake `op://`
reference, and they assert the URL is masked.

## Pull requests

Open them ready for review, against `main`. Do not open a draft. One logical change. The description
says what changed and that `pnpm check` passed. This repo is private, and Derek reviews the pull
requests. Cursor Bugbot and Cursor Security Review run on every ready pull request; their findings
get fixed. A Wiz finding with no rule, no file, and no line is ignored.

## Releases

See the README for how a release is cut. Contributors do not run `pnpm release` or push a `v*` tag
unless Derek asked for a release. Publish stays on `.github/workflows/publish.yml`, which publishes
to npm and then creates the GitHub Release.

The migration flow is described in the README. This guide does not restate it.
