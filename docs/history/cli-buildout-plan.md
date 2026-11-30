# CLI buildout plan

> **Historical.** Cursor's cloud agent wrote this plan on 2026-11-26 for Sandpiper's first build. It
> is kept for its reasoning: why Supabase is treated as a CLI and not an ORM, the Prisma 8 command
> names, why no spinner runs over a child's output, why default commands pass `--remote` and
> `--yes`, and why Sandpiper runs `exec` instead of `dlx`. `README.md` is the behavior spec. Where
> this plan and the README disagree, the README is right.
>
> Out of date since it was written:
>
> - **Resolving URLs.** Sandpiper no longer runs `varlock load`. Targets come from `.env.schema` or
>   `sandpiper.targets`, are resolved only after the person picks one, and `op://` values are read
>   with `op read`. See the README, "Resolving a target".
> - **What is printed.** The redacted command line this plan prints is gone. Sandpiper prints no
>   command line at all. See the README, "What is printed".
> - **Scope.** Generate (Payload), configurable targets, the merge gate, drift and push-managed
>   checks, the typed target confirmation, and the migrate log were all added later.
> - **Varlock wrapping.** Payload commands are not wrapped in `varlock run`, because Payload loads
>   varlock itself.
> - **Modules.** `src/env.ts` was replaced by `src/schema.ts`, and most of `src/` came later. See
>   `AGENTS.md`, "Project Structure".
> - **Tests.** "No test runner" and "no e2e or integration tests" were superseded. Vitest with V8
>   coverage is part of `pnpm check`, and Codecov holds the patch to 100%.
> - **`bin/`.** `bin/sandpiper.mjs` is tracked in git, not ignored.
>
> Edits since Cursor wrote it are limited to this note, the links to the original requests (which
> are not tracked), Derek's name in place of pronouns, and the outcome of the open decision.

Implementation plan for the CLI buildout request on the scaffold described in the initial
scaffolding request. The scaffold is already on `main`: TypeScript under `src/`, pnpm, Oxlint,
Oxfmt, a tsdown bundle at `bin/sandpiper.mjs`, and `chalk`, `commander`, `inquirer`, and `ora`. This
plan replaces the placeholder in `src/cli.ts`. It does not add a test runner, and it does not change
the toolchain.

Command names below were taken from the docs linked in the spec, re-checked November 26, 2026.
Prisma's linked page is the ORM 8 migration model. Supabase is a migration CLI, not an ORM.

## Decisions left for Derek

Everything else in this plan is a default and should be built as written.

**Outcome:** Derek approved the production confirmation, and it shipped as recommended below.

**Production confirmation.** The spec's only gate is the environment prompt. It never asks a second
time. Shipping an extra prompt changes the flow Derek wrote; skipping it means one list selection
runs production migrations.

Recommendation: after the environment prompt, when the action is MIGRATE and the environment is
PRODUCTION, ask `Apply migrations to production?` with inquirer's `confirm`, default **No**. No
skips the command and exits 0 with a short "Cancelled." STATUS does not ask, including against
production. Ctrl+C stays exit 130, which `src/index.ts` already maps from inquirer's
`ExitPromptError`.

If Derek rejects the extra prompt, delete that one question and keep the rest, including `--yes` on
Supabase's default migrate command (see Supabase below).

## Settled defaults

- Detect the tool from the target `package.json` (and `supabase/config.toml`). Either `db:migrate`
  or `migrate` is enough. When both exist, run `db:migrate`.
- Inject the chosen URL by setting `DATABASE_URL` on the child. Default commands also pass the flag
  that tool actually reads. Do not rewrite a user's script.
- Read `process.env`. If the target depends on `varlock`, also resolve through
  `varlock load --format json`. Do not parse `.env` files.
- Treat `varlock` in `dependencies`, `devDependencies`, or `optionalDependencies` as present. Invoke
  it with the **target** project's package manager, via `exec` of the installed binary.
- Stream the child process. Use `ora` for the lines before and after, not a spinner during the
  command.
- A failed child exits with that child's status code. Sandpiper's own failures exit 1.

## What the scaffold already settled

| Item                        | Fact                                                                                                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language / runtime          | TypeScript, Node `>=22.13.0` (`.nvmrc` is 24.22.3). ESM, `.ts` import extensions, strict `tsc`.                                                                                         |
| Sandpiper's package manager | pnpm 12.23.0. This is Sandpiper itself, not the project Sandpiper runs against.                                                                                                         |
| Lint / format               | Oxlint and Oxfmt. No semicolons, single quotes, trailing commas, print width 100.                                                                                                       |
| Bundle                      | `tsdown.config.ts` writes one executable ESM file, `bin/sandpiper.mjs`, and inlines every dependency. `bin/` is gitignored.                                                             |
| CLI libraries               | `chalk`, `commander`, `inquirer`, and `ora` are **devDependencies on purpose**, because the published file needs nothing but Node. New code uses those four. Add no runtime dependency. |
| Program shape               | `src/index.ts` parses argv and maps failures to `process.exitCode` (1, or 130 for Ctrl+C at a prompt). `src/cli.ts` defines the Commander program. Keep both roles.                     |
| Verification                | `pnpm check` is lint, format check, typecheck, and build. Preferences forbid e2e and integration tests.                                                                                 |

Do not change `tsdown.config.ts`, `tsconfig.json`, `.oxlintrc.json`, `.oxfmtrc.json`, the `bin`
field, or the `check` script.

The placeholder `runPlaceholder` in `src/cli.ts` exists to prove the bundle. Delete it. `--help` and
`--version` keep working with no `package.json` and no TTY, because Commander handles them before
the action.

## ORMs supported

### Unambiguous

The four tools are Prisma, Drizzle, Payload, and Supabase. The spec links each tool's migration
docs, and the missing-script branch says to consult those docs for the default command.

### Conflicts

The scaffolding doc's purpose is "detecting the database/ORM provider". The spec never says how. It
only says "the derived ORM" once a migrate script is missing.

The spec calls all four ORMs. Supabase is not one. The
[deployment guide](https://supabase.com/docs/guides/deployment/database-migrations) and the
[CLI reference](https://supabase.com/docs/reference/cli/supabase-db) describe the Supabase CLI
applying SQL files in `supabase/migrations`. There is no Supabase ORM in this flow.

Prisma's linked page,
[How migrations work](https://www.prisma.io/docs/orm/migrations/how-migrations-work), is ORM 8.
`prisma migrate deploy` and `prisma migrate status` are the ORM 7 commands. ORM 8 renamed them.

Drizzle's [migrations](https://orm.drizzle.team/docs/migrations) and
[`migrate`](https://orm.drizzle.team/docs/drizzle-kit-migrate) pages have no command that reports
applied-versus-pending against a database.
[`drizzle-kit check`](https://orm.drizzle.team/docs/drizzle-kit-check) checks that migration files
do not collide. It does not connect.

### Resolution

Detect a **tool**, and say "tool" in prompts and errors. Supabase is labeled "Supabase CLI".

Look only at the current working directory. Do not walk parents.

| Tool     | Declared when any of these keys is in `dependencies`, `devDependencies`, or `optionalDependencies` | Also detected when            |
| -------- | -------------------------------------------------------------------------------------------------- | ----------------------------- |
| Prisma   | `prisma`, `@prisma/client`                                                                         | —                             |
| Drizzle  | `drizzle-kit`, `drizzle-orm`                                                                       | —                             |
| Payload  | `payload`                                                                                          | —                             |
| Supabase | `supabase`                                                                                         | `supabase/config.toml` exists |

`peerDependencies` do not count. `@payloadcms/db-postgres` does not count; the `payload` package is
the CLI.

- A migrate script is enough on its own. If none of the four is detected, run the script anyway and
  do not invent a tool.
- No script and no tool: exit 1,
  `No db:migrate or migrate script found, and no supported tool (Prisma, Drizzle, Payload, or Supabase) was detected.`
- No script and exactly one tool: warn
  `No db:migrate or migrate script found. Using the default <tool> command.` and use the table in
  "Default commands".
- No script and more than one tool: prompt
  `More than one tool was found. Which should Sandpiper run?` with only the detected tools. This is
  the common Payload-on-Supabase and Prisma-on-Supabase case. Do not pick silently.
- A script plus several tools: do not prompt. The script is the command. If Supabase was detected or
  the script string contains `supabase`, warn that a script is not given the selected URL (see
  injection).

Prisma and Drizzle defaults need the CLI package, not just the client:

- Prisma detected only from `@prisma/client`, with no `prisma` package: exit 1,
  `Prisma was detected from @prisma/client, but the prisma CLI is not installed.`
- Drizzle detected only from `drizzle-orm`, with no `drizzle-kit`: exit 1,
  `Drizzle was detected from drizzle-orm, but drizzle-kit is not installed.`

Read the installed Prisma major from `node_modules/prisma/package.json` (`version`). Major `>= 8`,
including `8.x.x-rc`, uses the ORM 8 commands. Major `< 8` uses `migrate status` / `migrate deploy`.
If `prisma` is declared and that file is missing, exit 1 and tell the user to install with the
detected package manager. Do not guess, and do not `npx` a fresh Prisma.

## CLI workflow

Run `sandpiper` with no subcommands. The action is the flow below. Add a short `addHelpText` so
`--help` describes it. Do not add `--env`, `--action`, or `--yes` flags; the spec is interactive.

Fail closed before the first prompt when that is possible (no `package.json`, bad JSON, no URL,
missing binary). Check for a TTY immediately before the first prompt. If stdin or stdout is not a
TTY, exit 1 with `Run sandpiper in a terminal.` `--help` and `--version` never reach that check.

### 1. `package.json`

**Unambiguous.** The working directory must contain `package.json`. If it does not, exit with an
error that this is not a Node.js project.

**Conflicts.** None. The scaffold does not load a target project yet.

**Resolution.** Read `package.json` as UTF-8 and `JSON.parse` it. Missing file: exit 1,
`Current directory is not a Node.js project (no package.json).` Invalid JSON: exit 1, include the
parse error, do not dump the file. A missing `scripts` object means there are no scripts.

### 2. `db:migrate` and `migrate`

**Unambiguous.** Look at `scripts` in that `package.json`. The failure branch says "a migrate script
is not found" and then warns that the default command for the derived tool will be used. So a
missing script is a warning, not a fatal error, once a tool is known.

**Conflicts.** The success branch says the CLI checks for two scripts and does not say whether that
means both or either. It does not say which runs when both exist and they differ.

**Resolution.** A script counts when its value is a string and is not empty after trim.

- Both `db:migrate` and `migrate`: run `db:migrate`. It is listed first and is the more specific
  name.
- Only one: run that one.
- Neither: the warning in the detection section, then the default command.

Do not run both. Do not concatenate them.

### 3. Varlock

**Unambiguous.** If the target depends on `varlock`, the chosen command must run under
[`varlock run`](https://varlock.dev/reference/cli/load-and-run/). If the chosen script already
includes `varlock`, leave it alone. If it does not, prepend a `varlock run --` invocation.
`varlock run` exits with the child's status, and exits non-zero without starting the child when its
own config is invalid. Sandpiper should surface that the same way as any other failed command.

**Conflicts.**

- The spec says "a varlock dependency" and then hardcodes `pnpm dlx varlock run --`. Sandpiper is a
  pnpm project. The target project is not. Varlock's own
  [usage](https://varlock.dev/getting-started/usage/) and
  [install](https://varlock.dev/getting-started/installation/) docs use `pnpm dlx` / `npx` /
  `yarn dlx` / `bunx` for `varlock init`, and `pnpm exec --` / `npm exec --` / `yarn exec --` /
  `bunx` once `varlock` is a dependency. `dlx` downloads a copy. `exec` runs the installed one.
- "Dependency" can be read as `dependencies` only. CLIs are often in `devDependencies`. The spec
  does not mention `devDependencies`.

**Resolution.** `varlock` is present when the key `varlock` is in `dependencies`, `devDependencies`,
or `optionalDependencies`.

The chosen script "includes varlock" when its string contains `varlock`. Default commands do not, so
they get wrapped.

Prepend the installed binary, not `dlx`:

| Target package manager | Wrap                                    |
| ---------------------- | --------------------------------------- |
| pnpm                   | `pnpm exec -- varlock run -- <command>` |
| npm                    | `npm exec -- varlock run -- <command>`  |
| yarn 2+                | `yarn exec -- varlock run -- <command>` |
| yarn 1                 | `yarn run varlock run -- <command>`     |
| bun                    | `bunx varlock run -- <command>`         |

If `varlock` is declared and `node_modules/.bin/varlock` is missing, exit 1 and tell the user to
install with the detected package manager. Do not `dlx` a different version.

Package manager of the **target** project, in this order:

1. `packageManager` in `package.json`, the name before `@` (`pnpm@12.23.0` → `pnpm`). Accept `npm`,
   `pnpm`, `yarn`, `bun`.
2. Else the lockfile in the working directory: `pnpm-lock.yaml`, then `bun.lock` or `bun.lockb`,
   then `yarn.lock`, then `package-lock.json`.
3. Else `npm`, and warn `No packageManager field or lockfile found. Using npm.`

`packageManager` wins over a stray lockfile. Yarn major: from `packageManager` when it is `yarn@x`,
otherwise yarn 2+ when `.yarnrc.yml` exists, otherwise yarn 1.

If that binary is not on `PATH`, exit 1 naming it. Do not fall through to another package manager.

How the inner command is invoked so `node_modules/.bin` is visible:

| Package manager | Run a script                 | Run a default binary        |
| --------------- | ---------------------------- | --------------------------- |
| pnpm            | `pnpm run <script>`          | `pnpm exec -- <bin> <args>` |
| npm             | `npm run <script> -- <args>` | `npm exec -- <bin> <args>`  |
| yarn 2+         | `yarn run <script>`          | `yarn exec -- <bin> <args>` |
| yarn 1          | `yarn run <script>`          | `yarn run <bin> <args>`     |
| bun             | `bun run <script>`           | `bunx <bin> <args>`         |

Payload's docs say to run migrations through the package manager, and projects usually have
`"payload": "cross-env PAYLOAD_CONFIG_PATH=... payload"`. When `scripts.payload` exists, the Payload
default command is that script plus the migrate argument (`pnpm run payload -- migrate:status`,
`npm run payload -- migrate:status`, `yarn payload migrate:status`,
`bun run payload migrate:status`). When it does not exist, use the exec form on the `payload`
binary.

A wrapped script looks like `pnpm exec -- varlock run -- pnpm run db:migrate`. The environment
passed to the outer spawn is inherited all the way in.
[Varlock gives process environment the highest precedence](https://varlock.dev/guides/environments/),
so a `DATABASE_URL` set on that spawn overrides a `DATABASE_URL` in the target's `.env.schema`. That
is what makes the selected staging or production URL win.

### 4. Environment variables

**Unambiguous.** The four names are `DATABASE_URL_STAGING_UNPOOLED`, `DATABASE_URL_STAGING`,
`DATABASE_URL_PRODUCTION_UNPOOLED`, and `DATABASE_URL_PRODUCTION`. Prefer an `_UNPOOLED` value. If
the run has only the bare name, warn that migrations should use an unpooled connection. If nothing
usable is set, exit with an error.

**Conflicts.**

- The spec nests those four names under one yes/no, which reads as "all four must be set". It also
  says to continue when `_UNPOOLED` is set and only warn when it is not. Those cannot both be the
  gate.
- None of these tools reads `DATABASE_URL_STAGING` or `DATABASE_URL_PRODUCTION`. Prisma ORM 8 reads
  `db.connection` in `prisma.config.ts` (the linked page's example is `process.env["DATABASE_URL"]`)
  or the `--db` flag. Drizzle Kit reads `dbCredentials.url` in `drizzle.config.ts` (the
  getting-started docs set that to `process.env.DATABASE_URL`) or `--url`. Payload does not look up
  a URL; `payload.config.ts` passes one into the adapter, and the current Postgres docs use
  `process.env.DATABASE_URL` (`DATABASE_URI` is an older template name;
  `@payloadcms/db-vercel-postgres` defaults to `POSTGRES_URL`). Supabase does not read
  `DATABASE_URL`. `supabase migration list` and `supabase db push` hit the local stack unless
  `--remote=<url>` is set.
- The spec does not say where the four names are read from. Node does not load `.env`. The scaffold
  has no dotenv dependency. Prisma loads `.env` for its own process; that does not put
  `DATABASE_URL_STAGING` into Sandpiper's process. Varlock loads its schema only inside
  `varlock load` / `varlock run`.

**Resolution.** An environment is available when at least one of its two names is non-empty after
trim. Empty string is unset. Do not rewrite the URL (do not strip `pgbouncer` or similar).

| What is set                          | What is offered        |
| ------------------------------------ | ---------------------- |
| A staging name and a production name | Staging and Production |
| Only a staging name                  | Staging only           |
| Only a production name               | Production only        |
| Neither                              | Exit 1                 |

Within a pair, `*_UNPOOLED` wins. If that pair uses the bare name, warn at resolution time, before
the prompt, even if the user might pick the other environment:
`Using DATABASE_URL_STAGING without an unpooled URL. Migrations should use an unpooled connection.`
Same sentence for production. No warning for a pair that has the unpooled name.

Exit text when neither pair exists:
`No staging or production database URL is set. Set DATABASE_URL_STAGING_UNPOOLED or DATABASE_URL_STAGING, and/or DATABASE_URL_PRODUCTION_UNPOOLED or DATABASE_URL_PRODUCTION.`

Still prompt when only one environment is available. The list has one choice. The user sees the
target and confirms it with Enter. Do not auto-run because only one URL was set.

Where values come from:

1. If `varlock` is present, run `<pm> exec -- varlock load --format json` (bun:
   `bunx varlock load --format json`). Capture stdout. Do not inherit stdio, do not use `--agent`
   (it redacts the values), and never write the JSON or the URLs to the terminal. On a non-zero
   exit, print varlock's stderr and exit with varlock's status.
2. Overlay: for each of the four names, a non-empty `process.env` value wins, otherwise the varlock
   value. That matches varlock's own precedence.
3. If `varlock` is not present, use `process.env` only.

Do not parse `.env`, `.env.local`, or `.env.schema`. If the names are missing, the error above is
the whole remedy. A plain `.env` is not read.

### 5. Action prompt

**Unambiguous.** Ask for STATUS or MIGRATE and keep the answer.

**Conflicts.** None with the scaffold. inquirer is already the prompt library (`inquirer.prompt` in
`src/cli.ts`).

**Resolution.** A `list` prompt, `What do you want to do?`, choices `Status` and `Migrate`, default
`Status`.

### 6. Environment prompt and running the command

**Unambiguous.** Ask staging or production, then run the saved action with the URL for that
environment. Success: a success message and exit 0. Failure: show the error and exit non-zero.

**Conflicts.**

- The spec says to display a loading spinner and then execute. Prisma, Drizzle, Payload, and
  Supabase write progress, SQL, and tables to the terminal. `ora`'s spinner occupies stderr and does
  not coexist with a child whose stdio is inherited. Hiding that output behind a spinner drops the
  only record of what was applied. Supabase's `db push` also asks its own question unless `--yes` is
  passed; a spinner with piped stdio would eat that question. `db push` defaults the question to No,
  so a run can end without applying anything.
- The spec says the command uses `DATABASE_URL_STAGING` / `DATABASE_URL_PRODUCTION`. The tools do
  not read those names. See the injection section.
- The spec does not mention a production confirmation. That decision is at the top of this plan.

**Resolution.** No spinner while the child runs.

1. Print one info line with `ora().info`, including the action, the environment, the tool or script
   name, and the redacted command (`--db $DATABASE_URL_STAGING_UNPOOLED`, never the URL).
2. `spawn` with `stdio: 'inherit'`, `shell: false`, `cwd` the working directory, and `env` a copy of
   `process.env` plus the injected names. On Windows, package-manager shims need `shell: true`;
   quote every argument so a URL cannot be split, and prefer the injected environment variable over
   putting the URL in argv when both work. Unix stays `shell: false`.
3. The child's stdout and stderr are the error detail. After a non-zero status, add one line with
   `ora().fail`: `Command failed (exit <n>).` Exit with `<n>`, not a blanket 1. Spawn failure
   (`ENOENT` and the like): print that error and exit 1. A signalled child exits `128 + signal`.
4. Status 0: `ora().succeed` with `Status completed.` or `Migrations completed.` Exit 0.
5. Do not call `process.exit`. Set `process.exitCode`, matching `src/index.ts`, so output can flush.
   Expected failures return after setting the code. Unexpected throws still hit the handler in
   `src/index.ts`.
6. Do not install an extra SIGINT handler around the child. Ctrl+C at a prompt is already exit 130.

#### Injection

Always set `DATABASE_URL` on the child to the chosen URL (unpooled preferred, else bare). Do this on
the outermost spawn, including a `varlock run` wrapper, so varlock keeps the override.

Do not edit `prisma.config.ts`, `drizzle.config.ts`, or `payload.config.ts`. Do not append flags
onto a user script. A script is run as `<pm> run <name>` with `DATABASE_URL` set, and the script is
responsible for honoring `DATABASE_URL`.

Default commands (no user script) also pass the flag the tool documents, because a config file often
points at the local database:

| Tool               | STATUS                                   | MIGRATE                                         |
| ------------------ | ---------------------------------------- | ----------------------------------------------- |
| Prisma 8+          | `prisma migration status --db <url>`     | `prisma db migrate --db <url> --no-advance-ref` |
| Prisma 7 and older | `prisma migrate status`                  | `prisma migrate deploy`                         |
| Drizzle            | `drizzle-kit check`                      | `drizzle-kit migrate --url <url>`               |
| Payload            | `payload migrate:status`                 | `payload migrate`                               |
| Supabase           | `supabase migration list --remote=<url>` | `supabase db push --remote=<url> --yes`         |

Prisma 8 sources: [`migration status`](https://www.prisma.io/docs/cli/migration-status),
[`db migrate`](https://www.prisma.io/docs/cli/db-migrate), and the spec's how-migrations-work page.
`--db` is how that CLI targets a database other than `db.connection`. Passing `--db` also skips
advancing the `db` ref, which a laptop run against staging must not rewrite. `--no-advance-ref`
states that explicitly. Do not pass `--to`; ref names are per project. `--db` puts the URL in the
process list. Accept that for the default command, and never print it. Prisma 7 has no `--db` flag;
`DATABASE_URL` is the whole mechanism, because `schema.prisma` uses `env("DATABASE_URL")` and an
existing environment variable overrides Prisma's `.env` load.

Drizzle STATUS is `drizzle-kit check`. Before spawning it, print
`Drizzle has no database status command. This checks migration files for conflicts and does not query the database.`
MIGRATE passes `--url` so `dbCredentials` in config is not stuck on the local database, and still
sets `DATABASE_URL` for configs that read it. Do not pass `--dialect`; the config file owns that.
`check` ignores the URL. Set `DATABASE_URL` anyway so the environment is consistent.

Payload has no URL flag. [Postgres adapter docs](https://payloadcms.com/docs/database/postgres) use
`process.env.DATABASE_URL`. Also set `DATABASE_URI` to the same value for older templates. If
`@payloadcms/db-vercel-postgres` is declared, also set `POSTGRES_URL` to the same value, because
that adapter defaults to it. Leave `POSTGRES_URL` alone otherwise.

Supabase default commands pass `--remote=<url>` as a single argv element. `--db-url` is the
deprecated flag (removed in CLI v4); do not use it. Without `--remote`, both commands target the
local stack and the environment prompt would be a lie. `--yes` is required on default MIGRATE:
`db push` otherwise asks once, defaults to No, and can exit without applying. Sandpiper's
environment prompt (and the production confirm, if kept) is the confirmation. STATUS does not pass
`--yes`. It is read-only.

Supabase detected only from `supabase/config.toml`, with no `supabase` package: run `supabase` from
`PATH`. If it is missing, exit 1, `Install the Supabase CLI, or add the supabase package.` If the
package is declared but not installed, use the same "install dependencies" error as the other tools.
Do not `npx supabase`.

When the command is a user script and Supabase was detected or the script contains `supabase`, warn
before running:
`This script is not passed the selected URL. The Supabase CLI reads --remote, not DATABASE_URL, so the script uses whatever target it already has.`
Then run it unchanged.

#### Default-command examples

Prisma 8 migrate, pnpm, no varlock, URL only in argv and in `DATABASE_URL`:

```text
pnpm exec -- prisma db migrate --db <url> --no-advance-ref
```

The same with varlock, because the default command does not mention varlock:

```text
pnpm exec -- varlock run -- pnpm exec -- prisma db migrate --db <url> --no-advance-ref
```

User script `db:migrate`, npm, varlock not mentioned in the script:

```text
npm exec -- varlock run -- npm run db:migrate
```

User script that already contains `varlock`:

```text
npm run db:migrate
```

Shown to the user as
`pnpm exec -- prisma db migrate --db $DATABASE_URL_PRODUCTION_UNPOOLED --no-advance-ref`.

### Exit codes

| Situation                                                                                                                                         | Code        |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Success, or the user answered No to the production confirm                                                                                        | 0           |
| Not a Node project, bad `package.json`, no script and no tool, CLI package missing, no URL, not a TTY, package manager or declared binary missing | 1           |
| `varlock load` or `varlock run` failed before the command                                                                                         | that status |
| Child exited `n`                                                                                                                                  | `n`         |
| Child killed by signal `k`                                                                                                                        | `128 + k`   |
| Ctrl+C at an inquirer prompt                                                                                                                      | 130         |

## Sequenced implementation

One branch off `main`. One ready-for-review pull request, never a draft, because Bugbot and security
review run on every PR. The agent that opens it subscribes and answers that feedback. Conventional
Commits. No e2e tests, no integration tests, no test runner, no fixture suite committed.

One commit is enough: `feat: run database migrations against staging or production`. Split only if
each commit leaves `pnpm check` green. Do not leave the placeholder and the real flow both wired up.

Replace the placeholder in place. Suggested modules, all under `src/`, imported with `.ts`
extensions:

| File             | Responsibility                                                                 |
| ---------------- | ------------------------------------------------------------------------------ |
| `src/index.ts`   | Keep the shebang, `parseAsync`, and the exit-code catch.                       |
| `src/cli.ts`     | Commander program. The default action calls the flow. Delete `runPlaceholder`. |
| `src/run.ts`     | Order the steps in this plan.                                                  |
| `src/project.ts` | `package.json`, script choice, package manager, tool detection, Prisma major.  |
| `src/env.ts`     | The four names, varlock load, pair resolution, warnings.                       |
| `src/command.ts` | Argv for a script or a default command, varlock wrap, redacted display line.   |
| `src/execute.ts` | `spawn`, inherit stdio, map the status.                                        |

`src/run.ts` can stay in `src/cli.ts` if the file stays readable. Do not add a dependency. Use
`node:fs/promises` and `node:child_process`.

Update `README.md` so it no longer says the migration flow is unimplemented. Describe the prompts,
the four tools, the URL names, and that `pnpm check` is the gate. Keep the toolchain and script
table.

### `pnpm check`, then a manual pass

`pnpm check` is the gate: `oxlint`, `oxfmt --check`, `tsc --noEmit`, `tsdown`.

Manual pass, not committed, against a temp directory, never a real database. Do not print a URL.

- `pnpm dev --help` and `pnpm dev --version` work with no prompts.
- A directory with no `package.json` exits 1.
- A `package.json` with no script, no tool, and no URLs exits 1.
- A `package.json` whose `migrate` script is `node -e "process.exit(0)"`, with only
  `DATABASE_URL_STAGING` set, warns about the unpooled URL, offers only Staging, and exits 0. Repeat
  with exit code 3 and confirm Sandpiper exits 3.
- A script of `node -e "if (!process.env.DATABASE_URL) process.exit(2)"` with a staging unpooled
  value exits 0, which shows the URL was injected, without the script printing it.
- Both `db:migrate` and `migrate` present: the redacted line shows `db:migrate`.
- Non-TTY `pnpm dev` in that directory exits 1 rather than hanging.
- `pnpm start` against the built `bin/sandpiper.mjs` for `--help` and the missing-`package.json`
  case.

Out of scope for this PR: generating migrations, rollbacks, non-interactive flags, parsing `.env`,
publishing the package, and editing a target project's config files.
