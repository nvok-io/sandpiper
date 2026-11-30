# AGENTS.md — Sandpiper

> AI coding agent instructions for the Sandpiper repository. Read this file in full before writing,
> editing, or deleting any code.
>
> One sentence to remember: **Sandpiper names the database it will touch, never prints how to reach
> it, and refuses what it cannot check.**

---

## Ground rules

- **Branch from and target `main`.** Create every PR branch from `main` and open the PR against
  `main`. This repository has no `staging` branch.
- **Use Conventional Commits.** Format every commit message according to
  [Conventional Commits](conventionalcommits.org), using a prefix such as `feat:`, `fix:`, or
  `chore:`.
- **Open PRs ready for review.** Never open a draft PR. Monitor every PR you open and address review
  feedback immediately, including comments from Cursor Bugbot and Cursor Security Review.
- **Install with the pinned pnpm.** Run `pnpm install`. `package.json` pins `pnpm@12.23.0` in
  `packageManager` and `devEngines`. Do not install or run scripts with npm or Yarn.
- **Ship tests with every behavior change.** All modified code must have test coverage in the same
  PR. Codecov holds the patch to 100%.
- **Never print a database URL.** Not the URL, not a masked host, and not the command line that
  carries it. Tests use fake values and assert they stay off the terminal.
- **Document every exported function.** Add a JSDoc comment to each one.
- **Avoid em dashes in prose.** Use them in written sentences only when absolutely required.

## Purpose

Use the conversation to learn how this repository works and how the team wants to work. Preserve
durable, useful knowledge in `docs/agent-memory.md` so future sessions can benefit from it.

The memory file is shared with everyone who can read this repository. It is not a transcript, a
personal profile, or a secret store.

### Memory checkpoint

After a meaningful correction or decision, and again before finishing a substantive task, ask: "What
did this thread teach me that would change what a future agent does in this repo?"

If the answer is nothing durable, make no memory edit. A long thread does not necessarily contain
anything worth saving.

#### Write without asking again

- An explicit request to remember something for this repository or team, provided it is safe to
  share and does not conflict with existing policy.
- A clearly stated project-wide decision: "We decided to..." or "In this repo, always..." Record its
  scope and rationale if known.
- A stable, verified repository fact that is hard to discover and would save future work. Cite a
  file, command, or PR that supports it when possible.

#### Apply now, but don't save as shared memory

- A one-off instruction such as "skip tests for this draft."
- An individual preference such as "I prefer shorter summaries."
- A tentative idea, an option under discussion, or advice the user has not accepted.
- A pattern inferred from repeated feedback unless the feedback also establishes that it applies to
  future work across this repository.

If a personal or inferred preference would be valuable as a team convention, ask one specific
question: "Should I record this as a repo-wide convention, or just apply it in this thread?" Do not
write it to shared memory while the answer is unknown.

Never save credentials, tokens, customer data, personal details, raw prompts or responses, or
sensitive logs. Record a sanitized technical lesson instead when that is useful and safe.

### How to update memory

1. Read the current file first. Update or remove stale entries instead of accumulating contradictory
   rules. If a new statement conflicts with a documented team decision and doesn't clearly supersede
   it, flag the conflict rather than silently replacing the old decision.
2. Write one concise entry per lesson. Include the scope, what to do, and why it matters. Link to
   the source of truth when one exists.
3. Don't copy facts already obvious from package scripts, configuration, or maintained docs. Edit
   the canonical doc instead if that's where the knowledge belongs.
4. Keep the edit in the working tree or the current task's normal PR. Never commit, push, open a PR,
   or change branches solely to persist memory unless the user or workflow has authorized that
   action.
5. If you changed memory, mention the file and summarize the change in your final reply. Distinguish
   an uncommitted edit from a change included in a PR. Don't say "I'll remember" if nothing was
   saved.

If an entry repeatedly guides work, suggest promoting it into the canonical contributor docs or
enforcing it with tooling. Don't promote a memory into a binding instruction without approval.

## Project Overview

Sandpiper (`@nvok/sandpiper` on npm, command `sandpiper`) is an interactive CLI that a person runs
from a Node.js project. It checks migration status, applies committed migrations to staging or
production, and, in a Payload project, generates a migration, reviews its SQL, and commits it on its
own. It detects the project's migration tool (Prisma, Drizzle, Payload, or the Supabase CLI),
resolves only the database target the person picks, injects that URL into the tool's child process,
and records each apply on the branch's pull request.

**It is human-only by design.** Without a TTY on stdin and stdout it exits 1 with
`Run sandpiper in a terminal.`, so CI, bots, and coding agents (you included) cannot drive it.
`--help` and `--version` work anywhere and need no `package.json`. There are no subcommands and no
`--env`, `--action`, or `--yes` flags. The menu is the interface.

**The README is the behavior spec.** Every prompt, refusal, typed phrase, error sentence, and
configuration key is documented in `README.md`. If the code and the README disagree, one of them is
a bug: fix the code or update the README in the same PR. `CONTRIBUTING.md` owns the contributor
process and deliberately does not restate the flow. The reasoning behind the first build is in
`docs/history/cli-buildout-plan.md`. That plan is historical, and its banner lists what has changed
since.

Sandpiper is built on:

- **Node.js** `>=22.13.0` at runtime (`engines`). Development uses `.nvmrc` and runs `src/index.ts`
  directly through Node's type stripping (`pnpm dev`)
- **TypeScript 7** (strict, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`,
  `verbatimModuleSyntax`, `.ts` import extensions, `noEmit`)
- **Commander**, **inquirer**, **ora**, and **chalk** for the CLI experience
- **tsdown** to bundle one minified, executable ES module, `bin/sandpiper.mjs`
- **Vitest** with V8 coverage, reported to **Codecov**
- **Oxlint** / **Oxfmt** for linting and formatting
- **commit-and-tag-version** for releases, published to npm by GitHub Actions with npm trusted
  publishing

The package has **no runtime dependencies**. The four CLI libraries are devDependencies on purpose:
tsdown inlines them, so the published file needs nothing but Node. Do not add a `dependencies`
entry.

---

## Environment

### Prerequisites

- Node.js from `.nvmrc` (`v24.22.3`). The published CLI supports `>=22.13.0`
- pnpm `12.23.0` (pinned. Corepack or `devEngines` fetches it)
- git, because the test harness builds real temporary repositories with `execFileSync('git', ...)`

### Env vars

There are none for developing Sandpiper, by design. The `DATABASE_URL_*` names, `.env.schema`, and
`op://` references belong to the **target** project Sandpiper runs against, never to this repo.
Tests use fake values (`postgresql://user:secret@db.example/app`, `op://vault/item/password`) and
clear the real names around each run. CI and publish authenticate to Codecov and npm through OIDC:
there is no `CODECOV_TOKEN` or `NPM_TOKEN`, and none should be added.

---

## Project Structure

The layout today (extend it; do not invent parallel structures):

```plaintext
src/
├── index.ts         # Shebang entry: parseAsync; Ctrl+C at a prompt exits 130, any other throw 1
├── cli.ts           # Commander program, help text, version from package.json
├── run.ts           # The flow: project, TTY check, action menu, tool choice, target prompt, dispatch
├── errors.ts        # ProjectError, EnvError, FlowStop (exit 0 is a cancel, anything else a refusal)
├── project.ts       # Target package.json: scripts, package manager, tools, Prisma major, adapters
├── config.ts        # The optional "sandpiper" key, plus path, branch, and remote validators
├── schema.ts        # .env.schema targets, op:// classification and `op read`, shell-export warnings
├── command.ts       # argv per package manager and tool, varlock wrapping, Payload apply detection
├── execute.ts       # spawn (inherit or pipe), Windows quoting, secret redaction, exit and signal codes
├── remote.ts        # Status and Migrate: preflight, merge gate, pending/drift/push checks, confirm, log
├── generate.ts      # Payload Generate: preflight, types and import map, migrate:create, review, commit
├── review.ts        # Risky-SQL line patterns on the new migration's `up` function
├── migrations.ts    # Migration folders, status-output parsers, pending and unknown names
├── payload-rows.ts  # Reads payload_migrations through a temporary `payload run` script
├── git.ts           # git wrappers: branch, fetch, merge-base, dirty and staged checks, identity
├── github.ts        # `gh pr view` merge gate and the `gh pr comment` migrate log
├── prompts.ts       # inquirer, ora, and chalk helpers; the typed phrases (PHRASES)
└── mask.ts          # Everything printed about a connection; URL redaction and ANSI stripping
test/
├── setup.ts         # Global mocks: node:child_process spawn and spawnSync, inquirer.prompt
├── support/         # harness.ts (temp projects, run capture), fixtures.ts, state.ts (stub queues)
└── *.test.ts        # One file per module, plus coverage-*.test.ts for the remaining branches
bin/sandpiper.mjs    # Bundle output, tracked in git
.github/workflows/   # ci.yml (pnpm check, Codecov upload), publish.yml (v* tag to npm, then Release)
assets/              # README logo
```

`run.ts` orders the steps. `remote.ts` and `generate.ts` own the sequence for each action. Every
other module owns one subject. Put a new check in the module that owns its subject and call it from
the sequence that needs it.

`bin/sandpiper.mjs` is tracked because the README size badge reads it from GitHub. `pnpm build` and
`pnpm check` rewrite it. `publish.yml` rebuilds it from the tag before packing, so the tracked copy
is never what ships.

### The menu (the whole interface)

`sandpiper` takes no arguments besides `--help` and `--version`. The action menu is Status (the
default), Migrate, and Generate (offered only when `payload` is installed). Status and Migrate then
ask for a target. Every gate after that is a prompt or a typed phrase: `reviewed`,
`skip merge check`, `apply all`, `unchecked`, or the target's name. The phrases live in `PHRASES` in
`src/prompts.ts` and in the README's "Typed phrases" table. Do not add a flag, a subcommand, or any
other non-interactive path; that was decided in the original build plan and the README states it.

---

## Development Commands

```bash
pnpm dev            # Run src/index.ts from source (pass args directly: pnpm dev --help)
pnpm build          # tsdown bundle to bin/sandpiper.mjs
pnpm start          # Run the built bin/sandpiper.mjs
pnpm lint           # oxlint (pnpm lint:fix applies fixes)
pnpm format         # oxfmt (pnpm format:check only reports)
pnpm typecheck      # tsc --noEmit
pnpm test           # vitest run, once
pnpm test:coverage  # vitest run --coverage, writes coverage/lcov.info
pnpm test:watch     # Local watch loop, not the gate
pnpm check          # lint + format check + typecheck + test:coverage + build
pnpm release        # commit-and-tag-version: bump, CHANGELOG.md, commit, tag (only when asked)
```

Run `pnpm check` before pushing. It is the gate locally, in `ci.yml`, and in `publish.yml`.

Pass arguments directly after the script name (`pnpm dev --help`, `pnpm release --dry-run`). pnpm
forwards a literal `--` to the script, so `pnpm release -- --dry-run` does not turn dry-run on.

You cannot run the interactive flow yourself, because it needs a TTY. `pnpm dev --help` and
`pnpm dev --version` are the only invocations that work without one. Exercise the flow through
`run()` in the test harness, which scripts the prompts and the child processes.

---

## Core Conventions

### Output and secrets (this is the spec)

The person sees which database Sandpiper will touch, never how to reach it.

- **Never on screen:** the resolved URL, a masked host (scheme, host, port, database name), the
  user, the password, or the spawned command line. Runners that would echo a script are started with
  their silent flag (`command.ts`).
- **The only identifiers:** the variable name, as
  `DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)` (`connectionLine` in `mask.ts`), and the
  target label, as `That was Staging.` The migrate log writes `(not shown)` where a host would go
  (`loggedHost`).
- **Menus:** an `op://` value shows as the reference, a literal URI as `(set)`, and a blank schema
  value as `(env file)` (`shownSecret` in `schema.ts`).
- **Errors and child output** pass through the redaction in `execute.ts` and `mask.ts`
  (`redactUrls`, `sanitizeDisplay`) before Sandpiper prints them.
- **Resolve late:** resolve only the target the person picked, and only after the pick. Production's
  secret is never fetched while staging is on screen, and nothing is written to a varlock cache.

Releases 1.1.8 and 1.1.9 tightened this ("keep resolved database URLs off the terminal", "hide
database hosts"). Do not loosen it.

### Fail closed

- Refuse before the first prompt when the problem is already knowable: no `package.json`, invalid
  JSON, no script and no tool, a missing binary, no TTY.
- When a safety check cannot finish, the existing pattern is to refuse or to require a typed phrase,
  never to pass silently. Migrate refuses when it cannot read status ("It does not apply blind"). A
  failed drift read continues only after `unchecked`. A missing or signed-out `gh` offers
  `skip merge check`. Follow that pattern for new checks.
- Migrate against Production asks `Apply migrations to production?` with a default of No, and every
  Migrate ends with typing the target's name.

### Exit codes and process control

| Situation                                       | Code       |
| ----------------------------------------------- | ---------- |
| Success, or a cancel (the person said no)       | 0          |
| Sandpiper's own refusal or failure              | 1          |
| `varlock run` failed before the command started | its status |
| The child exited `n`                            | `n`        |
| The child was killed by signal `k`              | `128 + k`  |
| Ctrl+C at an inquirer prompt                    | 130        |

- Never call `process.exit`. Set `process.exitCode` and return so output can flush.
- Expected stops throw `ProjectError`, `EnvError`, or `FlowStop` (`errors.ts`). `run.ts` maps them
  to a message and an exit code. Unexpected throws reach `index.ts` and exit 1.
- Do not install a SIGINT handler around a child.

### Running the target project's tools

- Use the **target** project's package manager (`packageManager` field, then lockfile, then npm with
  a warning) and its installed binaries through `exec`. Never `dlx` or `npx` a different copy. If a
  binary is missing, exit 1 and name what to install.
- Spawn with an argv array and `shell: false` on Unix. Windows needs `shell: true` for `.cmd` shims,
  so `execute.ts` quotes every argument and substitutes `%DATABASE_URL%` for the URL. Never
  concatenate raw arguments into a command string.
- Inject the URL by setting `DATABASE_URL` (or the configured `dbEnvVar`) on the outermost spawn,
  including a `varlock run` wrapper. Default commands also pass the flag the tool reads (`--db`,
  `--url`, `--remote=`). Never edit the target's `prisma.config.ts`, `drizzle.config.ts`, or
  `payload.config.ts`, and never append flags to a user's script.
- Do not run `varlock load`, and do not parse `.env` files as dotenv. Payload loads varlock itself:
  an outer `varlock run` makes it throw `root directory changed`. That is why Payload commands are
  not wrapped and why `childEnv` in `execute.ts` strips `__VARLOCK_ENV`.
- Tool detection reads the current directory only and never walks parents. `peerDependencies` do not
  count. Prisma's command names depend on the installed major, read from
  `node_modules/prisma/package.json`. The full default-command table is in the README under "How the
  URL is passed".

### Wording

- Error and warning sentences are part of the contract. The README quotes them and tests assert
  them. Change a sentence in the code, the README, and the test together.
- Say "tool", not "ORM". Supabase is the "Supabase CLI", because it applies SQL files and is not an
  ORM.
- Use the helpers in `prompts.ts` (`warn`, `ok`, `info`, `cancel`, `halt`, `confirm`,
  `typeToContinue`, `selectOne`) rather than calling ora or inquirer directly for those roles.
- Voice: short declarative sentences, specific, no exclamation marks.

### TypeScript

- **Strict mode is on**, with `noUncheckedIndexedAccess`. An indexed read is `T | undefined`. Use
  `!` only right after a length check that proves it, as `run.ts` does with `project.tools[0]!`.
- `erasableSyntaxOnly` is on because `pnpm dev` runs the source through Node's type stripping: no
  `enum`, no `namespace`, no constructor parameter properties.
- `verbatimModuleSyntax` is on: use `import type` for type-only imports. Import local modules with
  their `.ts` extension, and Node built-ins with the `node:` prefix.
- Avoid `any` (`typescript/no-explicit-any` warns). Always add JSDoc comments to exported functions.

### Testing

- **Vitest** runs `test/**/*.test.ts`. Tests live in `test/`, not next to the source.
- `test/setup.ts` replaces `spawn`, `spawnSync`, and `inquirer.prompt` for every test. Queue prompt
  answers with `setAnswers` and child results with `onSpawn` / `onSync` (`test/support/state.ts`).
  Drive the whole flow through the harness in `test/support/harness.ts`, which builds a temporary
  project, switches `cwd`, sets env vars, and restores all of it afterwards.
- Tests run serially (`fileParallelism: false`, `maxWorkers: 1`) because the harness changes
  `process.cwd()`, `process.env`, and `process.exitCode`. Keep it that way.
- **Do not add tests that need a real database, Docker, or the network.** Use the fakes in the
  harness (`SECRET_URL`, `MASKED_URL`, `OP_REF`) and `assertMasked` from `test/support/fixtures.ts`
  to prove a secret never reaches captured output.
- Coverage is V8 over `src/**/*.ts`. Codecov's patch target is 100% and the project status is
  informational. `ci.yml` checks out full history so the patch diff has a base.

### Imports & Formatting

- Formatting is **Oxfmt** (`.oxfmtrc.json`): no semicolons, single quotes, trailing commas, print
  width 100, two-space indent, imports sorted into groups (built-in and external, internal,
  relative, then type imports). Markdown prose is rewrapped at 100 columns. `CHANGELOG.md`,
  `bin/**`, and `pnpm-lock.yaml` are ignored. Run `pnpm format` before committing.
- Linting is **Oxlint** (`.oxlintrc.json`): correctness rules are errors, suspicious rules warn.
  Unused variables and arguments are allowed only with a `_` prefix. `bin` is ignored.

### Markdown & Documentation

- All documentation is written in Markdown.
- The README is the behavior spec. A behavior change updates it in the same PR.
- Run `pnpm format` after editing Markdown. Oxfmt rewraps prose at 100 columns and checks every
  Markdown file that is not gitignored, untracked ones included, so a new doc fails `pnpm check`
  until it is formatted. `.claude/requests/` is gitignored and exempt.
- Do not use em dashes (`—`) in written sentences unless absolutely required.

---

## What NOT to Do

- ❌ Do not print a database URL, a host, a user, a password, or the spawned command line, whether
  in output, an error, a log, or the pull request comment.
- ❌ Do not add a non-interactive path: no action, environment, or `--yes` flags, no subcommands,
  and no way around the TTY check. Sandpiper is human-only.
- ❌ Do not add a runtime dependency. The bundle inlines everything and must need nothing but Node.
- ❌ Do not `dlx` or `npx` a migration tool or varlock. Run the target project's installed binary.
- ❌ Do not edit a target project's config files, and do not rewrite its scripts.
- ❌ Do not run `varlock load`, read `.env` files as dotenv, or resolve a target before it is
  picked.
- ❌ Do not apply when status or the migrations table cannot be read. Refuse, or require the typed
  phrase.
- ❌ Do not call `process.exit` or add a SIGINT handler.
- ❌ Do not add tests that need a real database, Docker, or the network. The suite runs in-process
  against stubbed child processes and prompts.
- ❌ Do not commit secrets: no real database URL, `op://` secret, `.env` file, `NPM_TOKEN`,
  `CODECOV_TOKEN`, or GitHub token.
- ❌ Do not run `pnpm release` or push a `v*` tag unless a release was explicitly requested.
- ❌ Do not use em dashes (`—`) in written sentences unless absolutely required.

---

## Decision Rules

Every engineering and product decision must pass these questions, in order:

1. Do the URL, the host, and the command line stay off the terminal, the logs, and the pull request?
2. Does a person at a terminal still choose the action and the target, with nothing applied by
   default?
3. When a check cannot be completed, does Sandpiper refuse or require a typed phrase instead of
   proceeding?
4. Does the target project keep its own files, scripts, tool, and package manager untouched?
5. Does the published bundle still need nothing but Node?
6. Do the README, the error text, and the tests still agree?

If the answer to the first four is not an unambiguous yes, do not ship the change.

---

## PR & Commit Guidelines

- Commits follow **Conventional Commits** with a type the changelog understands: `feat`, `fix`,
  `docs`, `refactor`, `test`, or `chore`. `commit-and-tag-version` reads the commits on `main`, and
  a squash merge keeps the PR title, so the PR title follows the same form.
- Branch naming: `feat/`, `fix/`, `docs/`, `refactor/`, `test/`, and `chore/` prefixes.
- Keep commits atomic and PRs to one logical change. The description says what changed and that
  `pnpm check` passed.
- Dependency updates get their own commit, separate from feature code.
- Cursor Bugbot and Cursor Security Review run on every ready PR, and their findings get fixed. A
  Wiz finding with no rule, no file, and no line is ignored.
- Releases are cut by a maintainer with `pnpm release` and `git push --follow-tags`. `publish.yml`
  publishes the tag to npm and then opens the GitHub Release. See the README's "Releasing" section.
