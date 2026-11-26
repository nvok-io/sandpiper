# Sandpiper

Sandpiper is a CLI for running database migrations from your local machine. It will scan for
predetermined environment variables, detect the database/ORM provider, then prompt for the
environment whose database the migrations should run against.

The migration flow is not implemented yet. The current entry point is a placeholder that proves the
toolchain end to end.

## Requirements

- Node.js `>=22.13.0` (development uses the version in `.nvmrc`)
- pnpm, at the version pinned in `package.json`

## Getting started

```sh
pnpm install
pnpm dev      # run the CLI from source
pnpm build    # bundle to bin/sandpiper.mjs
pnpm start    # run the built CLI
```

Pass CLI arguments after the script name, e.g. `pnpm dev --help`.

## Scripts

| Script           | What it does                                                 |
| ---------------- | ------------------------------------------------------------ |
| `pnpm dev`       | Runs `src/index.ts` directly with Node.js type stripping     |
| `pnpm build`     | Bundles the CLI into `bin/sandpiper.mjs` with tsdown         |
| `pnpm start`     | Runs the built CLI                                           |
| `pnpm lint`      | Lints with Oxlint (`pnpm lint:fix` applies fixes)            |
| `pnpm format`    | Formats with Oxfmt (`pnpm format:check` only reports)        |
| `pnpm typecheck` | Type-checks with `tsc --noEmit`                              |
| `pnpm check`     | Verification gate: lint, format check, typecheck, then build |

Run `pnpm check` before pushing.

## Project layout

```
src/index.ts       Executable entry point: parses argv and maps failures to exit codes
src/cli.ts         Commander program definition
bin/               Build output (git-ignored)
tsdown.config.ts   Bundler configuration
.oxlintrc.json     Linter configuration
.oxfmtrc.json      Formatter configuration
```

## Build output

`pnpm build` produces one self-contained, executable ES module, `bin/sandpiper.mjs`. Every
dependency is inlined into it, which is why `chalk`, `commander`, `inquirer` and `ora` are listed
under `devDependencies`: the published package needs nothing installed besides Node.js.
