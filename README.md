# Sandpiper

Sandpiper is a CLI for running database migrations from your local machine. Point it at a Node.js
project and it detects how that project migrates, resolves the staging or production database URL,
and prompts before it runs anything.

Run `sandpiper` with no subcommands, in a terminal. `--help` and `--version` print and exit without
prompting, and they do not need a `package.json`.

## Prompts

1. **What do you want to do?** `Status` (the default) or `Migrate`.
2. **Which environment?** `Staging` and `Production` are listed only when that environment has a
   URL. One available environment is still shown, so the target is confirmed with Enter.
3. **Apply migrations to production?** Asked only for Migrate against Production. The default is No.
   No prints `Cancelled.` and exits 0. Status does not ask, including against production.

When the project has no `db:migrate` or `migrate` script and more than one tool is detected,
Sandpiper asks which tool to run before those prompts. Ctrl+C at a prompt exits 130.

## Tools

Detection looks at the current directory only. A dependency counts in `dependencies`,
`devDependencies`, or `optionalDependencies`.

| Tool         | Detected from                                |
| ------------ | -------------------------------------------- |
| Prisma       | `prisma` or `@prisma/client`                 |
| Drizzle      | `drizzle-kit` or `drizzle-orm`               |
| Payload      | `payload`                                    |
| Supabase CLI | `supabase`, or a `supabase/config.toml` file |

`db:migrate` wins when both migrate scripts exist. The script is the command, with the chosen URL
injected as `DATABASE_URL`. When neither script exists, Sandpiper warns and runs that tool's default
status or migrate command. Prisma and Drizzle need their CLI packages installed. The installed
Prisma major selects the command: 8 and newer use `migration status` / `db migrate`, older releases
use `migrate status` / `migrate deploy`.

## Database URLs

Sandpiper reads the process environment. It does not parse `.env` files. If the target depends on
`varlock`, it also runs `varlock load` and lets a non-empty process value win for each name. An
unpooled name wins over the bare name. A bare name prints a warning. Neither pair set is an error.

- `DATABASE_URL_STAGING_UNPOOLED`
- `DATABASE_URL_STAGING`
- `DATABASE_URL_PRODUCTION_UNPOOLED`
- `DATABASE_URL_PRODUCTION`

The URL is passed to the child process. Sandpiper does not print it, and it does not print the
command before the child runs. The child's own output is the record of the command.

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
| `pnpm release`   | Bumps the version, updates `CHANGELOG.md`, commits, and tags |

`pnpm check` is the verification gate. Run it before pushing.

## Project layout

```
src/index.ts       Executable entry point: parses argv and maps failures to exit codes
src/cli.ts         Commander program. The default action runs the migration flow
src/run.ts         Prompt order, fail-closed checks, and the child environment
src/project.ts     package.json, scripts, package manager, and tool detection
src/env.ts         Staging and production URL resolution
src/command.ts     Script and default-command argv, including the varlock wrapper
src/execute.ts     Spawns the command and maps its status
bin/               Build output (git-ignored)
tsdown.config.ts   Bundler configuration
.oxlintrc.json     Linter configuration
.oxfmtrc.json      Formatter configuration
```

## Build output

`pnpm build` produces one self-contained, executable ES module, `bin/sandpiper.mjs`. Every
dependency is inlined into it, which is why `chalk`, `commander`, `inquirer` and `ora` are listed
under `devDependencies`: the published package needs nothing installed besides Node.js.

## Releasing

Release from a clean checkout of `main`. The published package is `@nvok/sandpiper`. The command is
still `sandpiper`. CI publishes the tag and does not bump the version.

```sh
pnpm release --dry-run   # preview the bump, changelog, and tag
pnpm release             # bump package.json, update CHANGELOG.md, commit, and tag
git push --follow-tags
```

Pass `--dry-run` directly. `pnpm release -- --dry-run` does not turn dry-run on.
