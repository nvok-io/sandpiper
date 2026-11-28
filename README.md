<p align="center">
  <img src="assets/sandpiper-icon.svg" alt="Sandpiper icon" width="200">
</p>

<h1 align="center">
  sandpiper
</h1>

<p align="center">
  Interactive CLI to generate, check, and run database migrations.
</p>

<p align="center">
  Get started with sandpiper by running <code>pnpm add -D @nvok/sandpiper</code>
</p>

<div align="center">

[![PRs-Welcome][contribute-image]][contribute-url] [![NPM version][npm-image]][npm-url]
[![Downloads][downloads-image]][npm-url] [![GitHub Actions Workflow Status][build-image]][build-url]
[![Test coverage][coverage-image]][coverage-url] ![Size][size-image]

</div>

An interactive, human-only migration flow for Node.js projects. Named after the Arctic sandpipers,
the small long-winged shorebirds that breed on the tundra. A sandpiper's bill is short or slightly
drooped, and its legs are dark. A godwit's bill is very long and slightly upturned.

A person runs it from the project directory. It can check migration status, apply committed
migrations to staging or production, and, in a Payload project, generate a migration, review the
SQL, and commit that migration on its own. It shows which database it is about to touch, refuses the
applies that would be unsafe, and leaves a record. The chosen URL is injected into the child
process. The URL and the command line are never printed.

It refuses to run without a TTY, so CI, bots, and coding agents cannot drive it. `--help` and
`--version` still print, and they do not need a `package.json` or a terminal.

## Install in a project

The package is `@nvok/sandpiper`. The command is `sandpiper`. Unscoped `sandpiper` on npm is a
different package.

```sh
pnpm add -D @nvok/sandpiper
```

Add a script:

```json
{
  "scripts": {
    "sandpiper": "sandpiper"
  }
}
```

Then tell coding agents not to touch it. A suggested `AGENTS.md` snippet:

```markdown
`pnpm sandpiper` is the manual migration flow: check status or apply committed migrations to staging
and production, and in a Payload project generate and commit a migration on the feature branch. It
refuses to run without a TTY. Agents must not run it, or a tool's migrate or migrate-create command;
point the user to it instead.
```

### Requirements

- Node.js `>=22.13.0`. Development of this repo uses the version in `.nvmrc`.
- A terminal. Without a TTY on stdin and stdout, Sandpiper exits 1 with
  `Run sandpiper in a terminal.`
- The project's own migration tool, installed in that project. Sandpiper does not download one.
- git, for the branch checks, the dirty-folder refusal, and the migration commit.
- The [1Password CLI](https://developer.1password.com/docs/cli/) (`op`), signed in, when a target's
  value is an `op://` reference. Sandpiper reads that one reference with `op read`. It does not run
  varlock to resolve targets.
- The [GitHub CLI](https://cli.github.com/) (`gh`), signed in, for the [merge gate](#the-merge-gate)
  and the [migrate log](#migrate-log). Without it, the gate says why and asks for the override
  phrase, and the log line is printed instead of posted.

## Usage

```bash
pnpm sandpiper
sandpiper --help
sandpiper --version
```

Run it from the project root. In a monorepo, that is the package that owns the migrations. There are
no subcommands and no `--env`, `--action`, or `--yes` flags. The menu is the interface. Ctrl+C at a
prompt exits 130.

## The flow

1. **Generate**, in a Payload project, on the feature branch.
2. **Push** and wait for CI.
3. **Migrate to staging.**
4. **Merge** the feature branch once CI is green.
5. **Migrate to production** from the same feature branch. The merge gate checks that the branch's
   pull request is merged and green first.

Status is read-only. Use it at any point to see which migrations a database has run. It names the
variable and the target. It does not print the URL or a host.

### Menu

**What do you want to do?** `Status` is the default. `Migrate` applies. `Generate` is offered when
the `payload` package is installed. Generate does not ask for an environment, and it does not use a
database.

When the project has no `db:migrate` or `migrate` script and more than one tool is detected,
Sandpiper first asks **More than one tool was found. Which should Sandpiper run?** and lists only
the detected tools. A script is the command for Status and Migrate, so several tools do not prompt
in that case. The exception is a Payload apply script (`payload migrate`): Status runs
`migrate:status` instead, and Migrate still runs the script.

**Which environment?** `Staging` and `Production` are listed only when that environment has a URL.
One available environment is still shown, so the target is confirmed with Enter. Sandpiper does not
auto-run because only one URL was set. A configured project can offer other names. See
[Configuration](#configuration).

Before that list, and again at the start of Generate, Sandpiper warns if `DATABASE_URL` (or
[`dbEnvVar`](#configuration)) is already exported in the shell. It names the variable, shows an
`op://` reference when that is the value, and says to unset it unless you mean to develop against
that database. It does not print the URL or a host. It does not unset the variable, and it does not
stop. Under varlock the process environment wins over the schema, so a dev server would use whatever
that variable points at.

### status

A read-only smoke test.

1. Pick a target. The menu shows an `op://` reference as that reference, a blank schema value as
   `(env file)`, and a literal URI as `(set)`.
2. Resolve only that target. See [Resolving a target](#resolving-a-target).
3. Print the variable Sandpiper will set, and which variable it came from. The line does not include
   the URL or a host. See [What is printed](#what-is-printed).
4. Run the tool's status command. The child's own output is the record. Sandpiper does not print the
   command. For Payload, status is `payload migrate:status`. A `db:migrate` or `migrate` script that
   is `payload migrate` is the apply command, including when a flag and its value sit between the
   binary and `migrate`, so Status does not run it.
5. For Payload, when there is no user migrate script, also read `payload_migrations`. Warn when the
   database is push-managed, or has run a migration this checkout does not have. Status lists those
   names and does not stop.
6. Repeat which target it talked to: `That was <label>.`

Run it once per project against staging after adopting the tool. The line names
`DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)` and ends with `That was Staging.` The URL stays
on the child process.

Drizzle has no database status command. Status runs `drizzle-kit check` and prints
`Drizzle has no database status command. This checks migration files for conflicts and does not query the database.`
That check does not connect. There is no pending list to read, so the pending, drift, and branch
checks do not apply to Drizzle.

### migrate

Migrate applies the tool's pending migrations. It does not roll a migration back.

1. **Preflight.** Refuses when the migrations folder has uncommitted changes, so a database cannot
   record a migration the repo does not have. Committed migrations that are not pushed, or a branch
   with no upstream, warn, and the run continues. The folder is `src/migrations` for Payload,
   `prisma/migrations` for Prisma, and `supabase/migrations` for the Supabase CLI, unless
   [`migrationsDir`](#configuration) is set. Drizzle's folder lives in `drizzle.config`, which
   Sandpiper does not load.
2. **Pick a target.** Only the variable you pick is resolved, and only after you pick it.
3. **Production confirmation.** Migrate against Production asks `Apply migrations to production?`
   and defaults to No. No prints `Cancelled.` and exits 0. Status does not ask, including against
   production. Other targets do not ask this question.
4. **Merge gate**, for Production and any target flagged `requiresMerge`. This runs before that
   target's secret is resolved. See [The merge gate](#the-merge-gate).
5. **Resolve** the chosen target and print the variable Sandpiper will set, without the URL or a
   host. A host that looks like a pooler warns, and the warning does not name the host. See
   [Pooler hosts](#pooler-hosts).
6. **Nothing pending.** For Payload, Prisma, and the Supabase CLI, Sandpiper reads that tool's
   status first. No pending rows means the target is up to date, and the migrate command does not
   run. If that status cannot be read, Migrate refuses. It does not apply blind. Drizzle has no
   pending list, so this step does not apply to it.
7. **Drift.** If the database has a migration the checkout does not have, Migrate stops. Status only
   lists the names. See
   [Migrations the checkout does not have](#migrations-the-checkout-does-not-have).
8. **Push-managed guard**, Payload only. See [Push-managed databases](#push-managed-databases).
9. **Other branches.** A pending migration that is not from this branch requires typing `apply all`.
   See [This branch](#this-branch).
10. **Confirm** by typing the target's name (`Staging`, `Production`, or the configured label). The
    prompt says to take a backup or snapshot first if the database matters. Any other answer
    cancels. Cancelling before the migrate command applies nothing and records nothing.
11. **Run** the tool. The command line is not printed. The URL is not printed. The child's stdout
    and stderr are inherited.
12. **Record** one line on the branch's pull request, whether migrate succeeded or failed, then show
    status again after a success. See [Migrate log](#migrate-log).

On success the line is `Migrations completed.` For status it is `Status completed.` A failed child
exits with that child's status code. Sandpiper's own failures exit 1. `varlock run` exits with its
own status when it fails before the command. A child killed by signal `k` exits `128 + k`.

#### How the URL is passed

Sandpiper sets `DATABASE_URL` on the child to the chosen URL. It does that on the outermost spawn,
including a `varlock run` wrapper, so the selected database wins. It does not edit
`prisma.config.ts`, `drizzle.config.ts`, or `payload.config.ts`, and it does not append flags onto a
user script.

A user script runs through the package manager with `DATABASE_URL` set. The script is responsible
for honoring it. When the script contains `supabase`, or Supabase was detected, Sandpiper warns
first:
`This script is not passed the selected URL. The Supabase CLI reads --remote, not DATABASE_URL, so the script uses whatever target it already has.`
Then it runs the script unchanged.

Default commands are used only when there is no `db:migrate` or `migrate` script. They also pass the
flag that tool reads. `db:migrate` wins when both scripts exist. Sandpiper runs one of them, not
both.

| Tool               | Status                                   | Migrate                                         |
| ------------------ | ---------------------------------------- | ----------------------------------------------- |
| Prisma 8+          | `prisma migration status --db <url>`     | `prisma db migrate --db <url> --no-advance-ref` |
| Prisma 7 and older | `prisma migrate status`                  | `prisma migrate deploy`                         |
| Drizzle            | `drizzle-kit check`                      | `drizzle-kit migrate --url <url>`               |
| Payload            | `payload migrate:status`                 | `payload migrate`                               |
| Supabase CLI       | `supabase migration list --remote=<url>` | `supabase db push --remote=<url> --yes`         |

The URL in a default command's arguments is never printed. Every Payload child also gets
`DATABASE_URI` set to the same value: the default command, `migrate:status`, `payload run`, and a
user script that invokes the Payload CLI. If `@payloadcms/db-vercel-postgres` is declared, those
children also get `POSTGRES_URL`. Otherwise `POSTGRES_URL` is left alone. Sandpiper does not rewrite
the user's script. Migrate still runs it. Status does not run it when the script is
`payload migrate`.

When the project depends on `varlock` (`dependencies`, `devDependencies`, or
`optionalDependencies`), a script that does not mention `varlock` is wrapped in `varlock run`. A
script that already mentions `varlock` is left alone. Payload is the other exception. Its default
command is not wrapped, whether it is the project's `payload` script or the `payload` binary. A user
`db:migrate` or `migrate` script is also left unwrapped when the script invokes the `payload` CLI.
Payload loads varlock itself. An outer `varlock run` sets `__VARLOCK_ENV`, Payload's env loader then
calls that integration again on a parent directory, and the integration throws
`root directory changed`. A script that does not invoke `payload` is still wrapped when it does not
mention `varlock`. Sandpiper removes `__VARLOCK_ENV` from the child environment so a value already
in the shell cannot take that path.

The package manager is the target project's: the `packageManager` field, otherwise the lockfile in
the working directory (`pnpm-lock.yaml`, then `bun.lock` or `bun.lockb`, then `yarn.lock`, then
`package-lock.json`), otherwise npm, with `No packageManager field or lockfile found. Using npm.`
Sandpiper runs the installed binary. It does not `dlx` a different copy. If that binary, or a
declared `varlock` binary, is missing, it exits 1 and names what to install.

### generate

Payload only. Prisma `migrate dev`, Drizzle's generate, and Supabase `migration new` are different
commands and are not this action. No database is used. Payload compares the current config with the
latest JSON snapshot in the migrations folder.

1. **Preflight.** The migrations folder must be clean. The branch must not be behind the base
   branch, or the new migration can repeat changes someone else already made. Being on the base
   branch, `main`, or `master` warns and asks to continue. A failed fetch asks to continue without
   that check. The shell-export warning runs here too.
2. **Regenerate types and the import map**, using the project's `generate:types` and
   `generate:importmap` scripts, or `payload generate:types` and `payload generate:importmap`. Files
   that change are listed so you commit them with the feature, not with the migration.
3. **Create** the migration with `payload migrate:create [name] --skip-empty`. No schema changes
   means it stops. The first migration is announced, confirmed, and named `initial` by default. The
   folder is created first and removed again if Payload writes nothing. Later migrations default to
   a timestamp-only name when the prompt is left blank. A project whose only adapter is
   `@payloadcms/db-mongodb` is refused, because those migrations are written by hand.
   `migrationsDir` is not read from the Payload config. Sandpiper warns when the folder does not
   exist yet.
4. **Review** the new file. See [Reviewing SQL](#reviewing-sql).
5. **Commit** the new migration files and `index.ts` by themselves, then offer to push. See
   [The migration commit](#the-migration-commit).

## What is printed

Before status, and again before migrate runs, Sandpiper prints the variable it will set:

```text
DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)
```

Status ends with `That was Staging.` The variable name and the target label are the only
identifiers. The resolved URL is not printed, and neither is a masked host (scheme, host, port, and
database name). The user and the password are never printed.

In the target menu, a secret still stored as `op://` is shown as that reference. A literal URI is
shown as `(set)`. A blank schema value is shown as `(env file)`.

## Resolving a target

Targets come from `.env.schema`, or from [`schemaFile`](#configuration). The convention is
`DATABASE_URL_<TARGET>_UNPOOLED`, or `dbEnvVar` plus that shape. An explicit
[`sandpiper.targets`](#configuration) map replaces the convention. The part between the prefix and
`_UNPOOLED` is the target's name (`STAGING` is shown as `Staging`).

Sandpiper does not run `varlock load`, and it does not parse `.env`, `.env.local`, or `.env.schema`
as dotenv files. A non-empty value already in the process environment is used for that name, and it
wins over the schema. If the names are only in the process environment, that is enough. A schema
file is not required.

Otherwise, after you pick a target, and only then, Sandpiper resolves that value:

- An `op://` reference anywhere in the expression is read with `op read`.
- A plain or quoted URI is used as text.
- Anything else is skipped and explained. A target written as another varlock function, with no
  `op://` and no plain URI, is skipped.

Production's secret is not fetched while staging is on screen, and nothing is written to a varlock
cache. A target that is not marked `@sensitive` (honoring `@defaultSensitive`) gets a warning,
because varlock would otherwise print the value in its own summaries. Extra variables for that
target, from `extraEnvVars`, are resolved the same way, and only for the target that was picked.
They are looked up as `<NAME>_<TARGET>`.

Within a staging or production pair, the `_UNPOOLED` name wins over the bare name. If that pair uses
the bare name because the unpooled name is unset, Sandpiper warns before the prompt, even if you
might pick the other environment:
`Using DATABASE_URL_STAGING without an unpooled URL. Migrations should use an unpooled connection.`
The production sentence is the same shape. A pair that has the unpooled name does not warn for the
name. Neither pair set is an error:

`No staging or production database URL is set. Set DATABASE_URL_STAGING_UNPOOLED or DATABASE_URL_STAGING, and/or DATABASE_URL_PRODUCTION_UNPOOLED or DATABASE_URL_PRODUCTION.`

The four names are `DATABASE_URL_STAGING_UNPOOLED`, `DATABASE_URL_STAGING`,
`DATABASE_URL_PRODUCTION_UNPOOLED`, and `DATABASE_URL_PRODUCTION`. Empty string is unset. Sandpiper
does not rewrite the URL.

## Pooler hosts

After the URL is resolved, if the host looks like a pooler (`-pooler` or `pooler.`), Sandpiper warns
that migrations need the unpooled URL. The check is on the host, not on the variable name. The run
continues. A pooled host stored under the unpooled name still warns. Which URL was selected does not
change.

## This branch

Sandpiper fetches the base branch: `staging` when the remote has it, otherwise the remote's default
branch, or `sandpiper.baseBranch` when set. Migrations this branch adds are the files added between
the merge-base with that branch and `HEAD`.

Migrate prints two lists. Pending on the target, each marked "this branch" or "not from this
branch". Added by this branch, each marked pending or already applied. A pending migration that is
not from this branch requires typing `apply all`, because applying will run the other work too.

When that set cannot be computed, every pending migration counts as not from this branch and
`apply all` is required. That is the case on the base branch, `main`, or `master`; when the fetch
failed; when there is no common history; and when a merge commit adds nothing relative to the base.
A squash merge still works after the merge. A merge commit does not.

The check is the same for Payload, Prisma, and the Supabase CLI once the pending names are known.
Drizzle has no pending list.

## Migrations the checkout does not have

`payload migrate:status` hides rows that have no file, and Payload hides the dev-mode row from its
own migrate commands. Status and Migrate write a short read-only script, run it with `payload run`
(`PAYLOAD_MIGRATING=true`, no `onInit`), and delete it. If the database has a row other than the dev
row whose name is not a file in the migrations folder, Migrate stops. The usual cause is another
branch that was applied before it merged. Status lists those names and does not stop. A missing
`payload_migrations` table means nothing has been applied.

Prisma's status output and Supabase's `migration list` already describe that drift. Sandpiper uses
that text, without a side script. Drizzle has no database status, so this check does not apply to
it.

If the read fails, Migrate says why and continues only if you type `unchecked`. That also skips the
push-managed check.

## The merge gate

Production, in any capitalization, and any target with `requiresMerge: true` are gated. Before that
target's secret is resolved, Sandpiper runs `gh pr view` for the current branch. The pull request
must be `MERGED`, and every entry in `statusCheckRollup` must have finished as success, neutral, or
skipped. A pull request with no checks does not pass.

You can type `skip merge check` to continue. The production yes/no, when that question applies, and
the typed target name still follow. After the pending list is known, migrations that are in neither
the merged pull request's head commit nor the base branch (committed after the merge) need
`skip merge check` again.

`requiresMerge: false` turns the gate off for a target named Production. Staging is not gated unless
that target sets `requiresMerge`. The gate does not check out or pull. Applying from `main` cannot
find the feature pull request, so it needs the override. If `gh` is missing, signed out, or there is
no pull request, Sandpiper says why and offers the same phrase.

## Push-managed databases

When Payload runs in dev mode with `push` enabled, it writes a `payload_migrations` row named `dev`
with batch `-1`. That database was built by push, not by migrations. The first migration collides
with tables that already exist, and `payload migrate` would ask about data loss.

Migrate stops when it finds that row, before `payload migrate`. Status warns. The read is the same
one as the drift check. A failed read is the `unchecked` phrase.

The same pass warns when the only adapter is `@payloadcms/db-d1-sqlite`. D1 is reached through a
Worker binding, not a URI. The prompt asks whether to continue.

## Reviewing SQL

After create, Sandpiper prints the new file's `up` function, or the whole file if `up` cannot be
found. It highlights lines that can lose data or break the running app:

- `DROP` of a table, column, type, index, constraint, or schema
- `ALTER COLUMN ... TYPE`
- `SET NOT NULL`
- `RENAME`
- `TRUNCATE`
- `DELETE FROM`

Any hit requires typing `reviewed`. A SQLite table rebuild (`__new_`) adds a note to check that the
`INSERT` copies every column. No hits asks "Does this SQL look right?". Cancelling leaves the files
uncommitted.

The check is a line pattern. It does not parse SQL, and it does not read `down`. It runs on the
Payload file just created. It does not review Prisma or Supabase SQL.

## The migration commit

After review, Sandpiper refuses to commit if anything else is already staged. It lists the new
migration files and `index.ts`, asks to commit them (default yes), and prompts for a message
(default `chore: migrations`, editable, or `commitMessage` from config). The commit contains only
those paths. Generated type and import-map files stay out of it.

It then offers to push (default yes), using the existing upstream or `push -u` to the configured
remote. Skipping the commit leaves the files. The closing note is to wait for CI, then migrate to
staging before merging. An initial migration adds that it only applies cleanly to an empty database.

## Migrate log

Every migrate that reaches the tool's migrate command posts one comment with `gh pr comment`,
whether migrate succeeded or failed:

```text
sandpiper apply | 2026-10-27T21:45:09Z | Staging | (not shown) | applied | 20261020_101010_posts | Jamie Summers
```

The fields are fixed: UTC time, target, `(not shown)` in place of a host, `applied` or `failed`, the
migrations that were pending, and `git user.name` or else `user.email`. The line is wrapped in
backticks so `grep 'sandpiper apply |'` over the pull request's comments shows each database's
history for that change.

Recording never fails the run, because the database has already changed. With no pull request, or
when `gh` cannot comment, the line is printed to paste. Migrates that stop earlier record nothing.
After a successful migrate, Sandpiper prints status again.

## Typed phrases

| Phrase             | Where                   | Means                                                            |
| ------------------ | ----------------------- | ---------------------------------------------------------------- |
| `reviewed`         | generate, review        | The migration can lose data, and you read those statements.      |
| `skip merge check` | migrate, merge gate     | Migrate to a gated target without a merged, green pull request.  |
| `apply all`        | migrate, other branches | Also run pending migrations that are not from this branch.       |
| `unchecked`        | migrate, drift          | Go on although the migrations table or status could not be read. |
| the target's name  | migrate, last step      | Run the migrate command against that target.                     |

## Configuration

Everything under `sandpiper` in the target project's `package.json` is optional. Without it,
Sandpiper offers Staging and Production, uses `src/migrations` for Payload, and uses the built-in
base-branch rule.

```json
{
  "sandpiper": {
    "migrationsDir": "src/migrations",
    "schemaFile": ".env.schema",
    "dbEnvVar": "DATABASE_URL",
    "targets": {
      "Staging": "DATABASE_URL_STAGING_UNPOOLED",
      "Production": "DATABASE_URL_PRODUCTION_UNPOOLED",
      "Live EU": { "key": "DATABASE_URL_LIVE_EU_UNPOOLED", "requiresMerge": true }
    },
    "extraEnvVars": [],
    "baseBranch": "staging",
    "remote": "origin",
    "commitMessage": "chore: migrations"
  }
}
```

| Key             | Default                            | Role                                                                                                                                                                |
| --------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrationsDir` | `src/migrations`                   | Payload folder. Must match `db.migrationDir` when that is set. Prisma and Supabase keep their own folders unless this is set.                                       |
| `schemaFile`    | `.env.schema`                      | Where targets are declared.                                                                                                                                         |
| `dbEnvVar`      | `DATABASE_URL`                     | Variable the app reads. Set `DATABASE_URI` for an older project. Auto-discovery then looks for `DATABASE_URI_<TARGET>_UNPOOLED`.                                    |
| `targets`       | unset                              | Name to variable, or `{ "key", "requiresMerge" }`. Replaces the naming convention. The name is what you type. `requiresMerge` defaults to true only for Production. |
| `extraEnvVars`  | `[]`                               | Other per-target variables, looked up as `<NAME>_<TARGET>`.                                                                                                         |
| `baseBranch`    | `staging`, else the remote default | Branch features merge into.                                                                                                                                         |
| `remote`        | `origin`                           | Remote to fetch and push.                                                                                                                                           |
| `commitMessage` | `chore: migrations`                | Default message for the migration commit. You can edit it at the prompt.                                                                                            |

## Tools

Detection looks at the current directory only. It does not walk parents. A dependency counts in
`dependencies`, `devDependencies`, or `optionalDependencies`. `peerDependencies` do not count.

| Tool         | Detected from                                |
| ------------ | -------------------------------------------- |
| Prisma       | `prisma` or `@prisma/client`                 |
| Drizzle      | `drizzle-kit` or `drizzle-orm`               |
| Payload      | `payload`                                    |
| Supabase CLI | `supabase`, or a `supabase/config.toml` file |

`@payloadcms/db-postgres` does not count. The `payload` package is the CLI.

- A migrate script is enough on its own. If none of the four is detected, Sandpiper runs the script
  and does not invent a tool.
- No script and no tool exits 1:
  `No db:migrate or migrate script found, and no supported tool (Prisma, Drizzle, Payload, or Supabase) was detected.`
- No script and exactly one tool warns
  `No db:migrate or migrate script found. Using the default <tool> command.` and uses the table
  under [How the URL is passed](#how-the-url-is-passed).
- No script and more than one tool asks which tool to run. Payload on Supabase, and Prisma on
  Supabase, are the common cases. Sandpiper does not pick silently.

Prisma and Drizzle need their CLI packages, not just the client:

- Prisma detected only from `@prisma/client`, with no `prisma` package, exits 1:
  `Prisma was detected from @prisma/client, but the prisma CLI is not installed.`
- Drizzle detected only from `drizzle-orm`, with no `drizzle-kit`, exits 1:
  `Drizzle was detected from drizzle-orm, but drizzle-kit is not installed.`

The installed Prisma major is read from `node_modules/prisma/package.json`. Major 8 and newer,
including an `8.x.x-rc`, uses `migration status` and `db migrate`. Older releases use
`migrate status` and `migrate deploy`. If `prisma` is declared and that file is missing, Sandpiper
exits 1 and tells you to install with the detected package manager. It does not guess, and it does
not `npx` a fresh Prisma.

Supabase detected only from `supabase/config.toml`, with no `supabase` package, runs `supabase` from
`PATH`. If it is missing, the error is `Install the Supabase CLI, or add the supabase package.` A
declared package that is not installed uses the same install error as the other tools. Sandpiper
does not `npx supabase`.

The working directory must contain `package.json`. Missing file:
`Current directory is not a Node.js project (no package.json).` Invalid JSON exits 1 with the parse
error. Sandpiper does not dump the file. A missing `scripts` object means there are no scripts. A
script counts when its value is a non-empty string.

## Known gaps

- The command Sandpiper is about to run is never printed. The child's output is the record. Package
  managers that would echo the script are started with their silent flag. The outer `pnpm sandpiper`
  line is the parent process, and Sandpiper does not hide it.
- Sandpiper does not roll back a migration.
- `migrationsDir` is not read from the Payload config, and a Drizzle folder is not read from
  `drizzle.config`. Loading either would mean loading TypeScript. If Payload sets `db.migrationDir`,
  mirror it in `sandpiper.migrationsDir`. Generate warns when the folder does not exist yet.
- Target values are resolved by Sandpiper, not by varlock. Only an `op://` reference, a plain URI,
  or a value already in the process environment is used. Another varlock function is listed as
  skipped. The schema is read line by line: a `KEY=` line and the comment block directly above it.
  Multi-line values are not understood.
- The risky-SQL check is a line pattern on the new Payload `up` function. It catches the statements
  listed above, not every possible one, and it does not read `down`. Prisma and Supabase SQL files
  are not reviewed.
- Generate checks that the branch is not behind the base branch. It cannot tell whether another open
  pull request is about to add a migration. Two feature branches that both generate still need the
  usual rebase. Migrate catches the other half: a target that already ran the other branch's
  migration is refused until that work is merged in.
- "This branch" is computed from the merge base. Squash merges keep working after the merge. A
  branch merged with a merge commit adds nothing relative to the base afterwards, so its migrations
  show as not from this branch and `apply all` is required.
- The merge gate looks up the pull request for the current branch name only. Migrating to production
  from `main` needs `skip merge check`.
- If status output cannot be parsed, and Payload's table cannot be read either, Migrate refuses.
  Drizzle never has that table. Its status command checks files for conflicts and does not query a
  database.
- A project that runs Payload with `push: true` against a remote database is outside what this can
  protect before the `dev` row exists. Migrate refuses that database once the row is there. Nothing
  here stops a dev server from pushing to it. The shell-export warning is the notice for that risk.

## Development

```sh
pnpm install
pnpm dev      # run the CLI from source
pnpm build    # bundle to bin/sandpiper.mjs
pnpm start    # run the built CLI
```

Pass CLI arguments after the script name, for example `pnpm dev --help`. pnpm is pinned in
`package.json`.

### Scripts

| Script               | What it does                                                           |
| -------------------- | ---------------------------------------------------------------------- |
| `pnpm dev`           | Runs `src/index.ts` directly with Node.js type stripping               |
| `pnpm build`         | Bundles the CLI into `bin/sandpiper.mjs` with tsdown                   |
| `pnpm start`         | Runs the built CLI                                                     |
| `pnpm lint`          | Lints with Oxlint (`pnpm lint:fix` applies fixes)                      |
| `pnpm format`        | Formats with Oxfmt (`pnpm format:check` only reports)                  |
| `pnpm typecheck`     | Type-checks with `tsc --noEmit`                                        |
| `pnpm test`          | Runs the test suite once with Vitest                                   |
| `pnpm test:coverage` | Runs the suite with V8 coverage and writes `coverage/lcov.info`        |
| `pnpm check`         | Verification gate: lint, format check, typecheck, coverage, then build |
| `pnpm release`       | Bumps the version, updates `CHANGELOG.md`, commits, and tags           |

`pnpm check` is the verification gate. Run it before pushing.

### Project layout

```
src/index.ts       Executable entry point: parses argv and maps failures to exit codes
src/cli.ts         Commander program. The default action runs the migration flow
src/run.ts         Prompt order, fail-closed checks, and the child environment
src/project.ts     package.json, scripts, package manager, and tool detection
src/env.ts         Staging and production URL resolution
src/command.ts     Script and default-command argv, including the varlock wrapper
src/execute.ts     Spawns the command and maps its status
bin/               Build output
tsdown.config.ts   Bundler configuration
.oxlintrc.json     Linter configuration
.oxfmtrc.json      Formatter configuration
assets/            README logo
```

### Build output

`pnpm build` produces one self-contained, executable ES module, `bin/sandpiper.mjs`. Every
dependency is inlined into it, which is why `chalk`, `commander`, `inquirer`, and `ora` are
devDependencies. The published package needs nothing installed besides Node.js.

## Releasing

Release from a clean checkout of `main`. The published package is `@nvok/sandpiper`. The command is
still `sandpiper`. CI publishes the tag to npm and opens the GitHub Release. It does not bump the
version. Do not push a baseline tag just to mark `1.0.0`.

```sh
pnpm release --dry-run   # preview the bump, changelog, and tag
pnpm release             # bump package.json, update CHANGELOG.md, commit, and tag
git push --follow-tags
```

Pass `--dry-run` directly. `pnpm release -- --dry-run` does not turn dry-run on.
`commit-and-tag-version` is the `release` script. It bumps `package.json`, updates `CHANGELOG.md`,
commits, and tags `v*`. Oxfmt ignores `CHANGELOG.md`, because the generated compare links are wider
than the format check and would fail `pnpm check` on the tag.

`.github/workflows/publish.yml` runs only on `v*` tags. It installs, runs `pnpm check` (which builds
`bin/sandpiper.mjs`), packs with `npm pack`, installs that tarball in a temporary directory, and
runs the installed `sandpiper --help` and `sandpiper --version`. The reported version must match the
tag with the leading `v` removed. If that version is already on npm, the job fails and does not
publish. Otherwise it publishes that same tarball. After that publish succeeds, the same workflow
creates the GitHub Release. The title is the tag. The notes are generated by GitHub, not copied from
`CHANGELOG.md`. `--verify-tag` refuses to invent a missing tag.

`publishConfig.access` is `public`. Unscoped `sandpiper` is a different package already on npm.
There is no `NPM_TOKEN`. Publish uses npm trusted publishing: `permissions.id-token: write`,
workflow filename `publish.yml`, GitHub repository `nvok-io/sandpiper`, environment `Release`.

[contribute-image]: https://img.shields.io/badge/PRs-welcome-blue.svg
[contribute-url]: https://github.com/nvok-io/sandpiper/blob/main/CONTRIBUTING.md
[npm-image]: https://img.shields.io/npm/v/@nvok/sandpiper?logo=npm
[downloads-image]: https://img.shields.io/npm/dm/@nvok/sandpiper
[npm-url]: https://www.npmjs.com/package/@nvok/sandpiper
[build-image]:
  https://img.shields.io/github/actions/workflow/status/nvok-io/sandpiper/publish.yml?logo=github
[build-url]: https://github.com/nvok-io/sandpiper/actions/workflows/publish.yml
[coverage-image]: https://codecov.io/gh/nvok-io/sandpiper/branch/main/graph/badge.svg
[coverage-url]: https://app.codecov.io/gh/nvok-io/sandpiper
[size-image]: https://img.shields.io/github/size/nvok-io/sandpiper/bin%2Fsandpiper.mjs
