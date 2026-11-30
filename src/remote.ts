import ora from 'ora'

import { buildCommand, invokePayload, spawnsPayload } from './command.ts'
import { executeCommand, streamCommand } from './execute.ts'
import {
  addedFiles,
  commitHasPath,
  currentBranch,
  fetchBaseBranch,
  hasCommit,
  mergeBase,
  migrationsDirty,
  unpushedState,
} from './git.ts'
import { fetchPullRequest, prProblems, recordApply } from './github.ts'
import { connectionLine, loggedHost, poolerWarning, statusClosing } from './mask.ts'
import {
  guardDirs,
  isDevRow,
  listMigrationIds,
  migrationsDirFor,
  namesFromAddedFiles,
  parsePayloadStatus,
  parsePrismaStatus,
  parseSupabaseStatus,
  pendingFromRows,
  unknownFromRows,
} from './migrations.ts'
import { readMigrationRows } from './payload-rows.ts'
import {
  cancel,
  confirm,
  halt,
  info,
  ok,
  PHRASES,
  promptInput,
  typeToContinue,
  warn,
} from './prompts.ts'
import { isProductionLabel, resolveTarget } from './schema.ts'

import type { PullRequest } from './github.ts'
import type { DetectedProject, ToolId } from './project.ts'
import type { Target } from './schema.ts'

type Gate = { pr: PullRequest | null; overridden: boolean }

type BranchSet = {
  names: string[] | null
  reason: string | null
  base: string | null
}

/**
 * Runs Status against one target. It resolves only that target's URL, names the connection by
 * variable, and runs the project's script or the tool's status command with the URL set on that
 * child only. A script that is `payload migrate` runs `migrate:status` instead, so Status never
 * applies. For the default Payload, Prisma, and Supabase CLI commands it then reports migrations
 * the database has that the checkout does not. It ends with `That was <label>.` and sets
 * `process.exitCode` to the status command's exit code.
 */
export async function showStatus(input: {
  project: DetectedProject
  tool: ToolId | null
  target: Target
}): Promise<void> {
  info(`Resolving ${input.target.key} only.`)
  const resolved = await resolveTarget(
    input.target,
    input.project.config.schemaFile,
    input.project.cwd,
  )
  for (const message of resolved.warnings) warn(message)
  const pooled = poolerWarning(resolved.url)
  if (pooled) warn(pooled)
  printConnection(input.project.config.dbEnvVar, input.target.key)

  const env = commandEnv(
    input.project,
    resolved.url,
    resolved.extras,
    spawnsPayload(input.project.script, input.tool),
  )
  const built = buildCommand({
    packageManager: input.project.packageManager,
    yarnMajor: input.project.yarnMajor,
    script: input.project.script,
    tool: commandTool(input.project, input.tool),
    prismaMajor: input.project.prismaMajor,
    hasVarlock: input.project.hasVarlock,
    payloadScript: input.project.payloadScript,
    payloadVercelPostgres: input.project.payloadVercelPostgres,
    supabasePackage: input.project.supabasePackage,
    action: 'status',
    url: resolved.url,
  })
  for (const message of built.warnings) warn(message)

  const ran = await streamCommand({ cwd: input.project.cwd, argv: built.argv, env, echo: true })
  if (ran.status === 0) ok('Status completed.')
  else ora().fail(`Command failed (exit ${ran.status}).`)

  if (!input.project.script && input.tool === 'payload') {
    await reportPayloadRows(input.project, input.target, env)
  } else if (!input.project.script && (input.tool === 'prisma' || input.tool === 'supabase')) {
    reportTextDrift(input.tool, input.target.label, ran.output, ran.truncated)
  }

  console.log(statusClosing(input.target.label))
  process.exitCode = ran.status
}

/**
 * Runs Migrate against one target. A target with `requiresMerge` first needs a merged pull request
 * with green checks, or the typed phrase `skip merge check`. For Payload, Prisma, and the Supabase
 * CLI it lists the pending migrations first. It refuses when it cannot tell which migrations are
 * pending, when the database records migrations the checkout lacks, or when Payload's dev mode
 * pushed to it. Pending migrations from other branches need `apply all`, and Payload rows that
 * cannot be read need `unchecked`. A target that is up to date stops with exit 0.
 *
 * Production asks `Apply migrations to production?` with a default of No, and every target then
 * needs its label typed. After the apply it records the outcome on the pull request and, when the
 * tool is known, runs status again. `process.exitCode` is the apply's exit code.
 */
export async function applyMigrations(input: {
  project: DetectedProject
  tool: ToolId | null
  target: Target
}): Promise<void> {
  const gate = input.target.requiresMerge
    ? await mergeGate(input.project.cwd, input.target.label)
    : null

  let baseBranch: string | null = null
  if (input.tool === 'payload' || input.tool === 'prisma' || input.tool === 'supabase') {
    const fetched = fetchBaseBranch(
      input.project.cwd,
      input.project.config.remote,
      input.project.config.baseBranch,
    )
    if (fetched.ok) baseBranch = fetched.branch
    else {
      warn(`${fetched.message} Pending migrations cannot be matched to this branch.`)
    }
  }

  info(`Resolving ${input.target.key} only.`)
  const resolved = await resolveTarget(
    input.target,
    input.project.config.schemaFile,
    input.project.cwd,
  )
  for (const message of resolved.warnings) warn(message)
  const pooled = poolerWarning(resolved.url)
  if (pooled) warn(pooled)
  printConnection(input.project.config.dbEnvVar, input.target.key)

  const env = commandEnv(
    input.project,
    resolved.url,
    resolved.extras,
    spawnsPayload(null, input.tool),
  )
  let pending: string[] | null = null
  if (input.tool === 'payload' || input.tool === 'prisma' || input.tool === 'supabase') {
    pending = await pendingMigrations({
      project: input.project,
      tool: input.tool,
      target: input.target,
      url: resolved.url,
      env,
      baseBranch,
      gate,
    })
    if (pending === null) {
      process.exitCode = 0
      return
    }
  } else if (input.tool === 'drizzle') {
    info('Drizzle has no pending-migration list, so that check is skipped.')
  } else if (input.project.script) {
    warn(
      'A migrate script is set and Sandpiper cannot tell which tool owns it, so pending migrations will not be checked before it runs.',
    )
  }

  if (isProductionLabel(input.target.label)) {
    const apply = await confirm('Apply migrations to production?', false)
    if (!apply) cancel()
  }
  const typed = await promptInput(
    `Take a backup or snapshot first if this database matters. Type ${input.target.label} to apply migrations (anything else cancels):`,
  )
  if (typed !== input.target.label) cancel()

  const migrateEnv = commandEnv(
    input.project,
    resolved.url,
    resolved.extras,
    spawnsPayload(input.project.script, input.tool),
  )
  const built = buildCommand({
    packageManager: input.project.packageManager,
    yarnMajor: input.project.yarnMajor,
    script: input.project.script,
    tool: commandTool(input.project, input.tool),
    prismaMajor: input.project.prismaMajor,
    hasVarlock: input.project.hasVarlock,
    payloadScript: input.project.payloadScript,
    payloadVercelPostgres: input.project.payloadVercelPostgres,
    supabasePackage: input.project.supabasePackage,
    action: 'migrate',
    url: resolved.url,
  })
  for (const message of built.warnings) warn(message)
  const code = await executeCommand({
    cwd: input.project.cwd,
    argv: built.argv,
    env: migrateEnv,
    successLine: 'Migrations completed.',
  })
  recordApply({
    cwd: input.project.cwd,
    host: loggedHost(),
    label: input.target.label,
    outcome: code === 0 ? 'applied' : 'failed',
    names: pending,
    knownPr: gate?.pr?.number ?? null,
  })
  if (code !== 0) {
    process.exitCode = code
    return
  }

  if (!input.tool) {
    info('Sandpiper did not run status again because this migrate script is not tied to one tool.')
  } else {
    console.log('\nStatus after applying')
    const statusEnv = commandEnv(
      input.project,
      resolved.url,
      resolved.extras,
      spawnsPayload(null, input.tool),
    )
    const status = buildCommand({
      packageManager: input.project.packageManager,
      yarnMajor: input.project.yarnMajor,
      script: null,
      tool: input.tool,
      prismaMajor: input.project.prismaMajor,
      hasVarlock: input.project.hasVarlock,
      payloadScript: input.project.payloadScript,
      payloadVercelPostgres: input.project.payloadVercelPostgres,
      supabasePackage: input.project.supabasePackage,
      action: 'status',
      url: resolved.url,
    })
    for (const message of status.warnings) warn(message)
    const again = await streamCommand({
      cwd: input.project.cwd,
      argv: status.argv,
      env: statusEnv,
      echo: true,
    })
    if (again.status !== 0) warn(`Status after applying failed (exit ${again.status}).`)
  }
  process.exitCode = 0
}

/**
 * Refuses Migrate when a guarded migrations folder has uncommitted changes, or when git cannot
 * check it, so a database never records a migration the repository does not have. It warns when
 * those migrations are not pushed or the branch has no upstream. Drizzle's folder is checked only
 * when `sandpiper.migrationsDir` is set.
 */
export async function refuseDirtyTree(
  project: DetectedProject,
  tool: ToolId | null,
): Promise<void> {
  const dirs = guardDirs(project.config, tool, project.tools)
  const drizzleUnchecked =
    !project.config.migrationsDir &&
    (tool === 'drizzle' || (tool === null && project.tools.includes('drizzle')))
  if (drizzleUnchecked) {
    warn(
      'Sandpiper does not know this migrations folder. Drizzle keeps it in drizzle.config, which is not loaded. Set sandpiper.migrationsDir to check that the folder is committed.',
    )
  }
  if (dirs.length === 0) return
  for (const dir of dirs) {
    const dirty = migrationsDirty(project.cwd, dir)
    if ('error' in dirty) halt(dirty.error)
    if (dirty.dirty) {
      halt(
        `${dir} has uncommitted changes. Only apply migrations that are committed, or the database will record migrations the repo does not have.`,
      )
    }
    const pushed = unpushedState(project.cwd, dir)
    if (pushed === 'no-upstream') {
      warn(`This branch has no upstream, so migrations in ${dir} may not be on the remote yet.`)
    } else if (pushed === 'unpushed') {
      warn(`Some migrations in ${dir} are committed but not pushed.`)
    }
  }
  ok(dirs.length === 1 ? `${dirs[0]} is committed.` : 'The migrations folders are committed.')
}

async function pendingMigrations(input: {
  project: DetectedProject
  tool: 'payload' | 'prisma' | 'supabase'
  target: Target
  url: string
  env: NodeJS.ProcessEnv
  baseBranch: string | null
  gate: Gate | null
}): Promise<string[] | null> {
  const dir = migrationsDirFor(input.project.config, input.tool)!

  if (input.tool === 'payload') {
    return payloadPending(input, dir)
  }
  return textPending({ ...input, tool: input.tool }, dir)
}

async function payloadPending(
  input: {
    project: DetectedProject
    target: Target
    url: string
    env: NodeJS.ProcessEnv
    baseBranch: string | null
    gate: Gate | null
  },
  dir: string,
): Promise<string[] | null> {
  const built = statusCommand(input.project, 'payload', input.url)
  const ran = await streamCommand({
    cwd: input.project.cwd,
    argv: built.argv,
    env: input.env,
    echo: true,
  })
  if (ran.status > 128) halt('', ran.status)
  const statusRows = ran.truncated ? null : parsePayloadStatus(ran.output)
  if (!statusRows) warn('Could not read the migrate:status table; working from the database rows.')

  const repo = await listMigrationIds(input.project.cwd, dir, 'payload')
  const db = await readMigrationRows({
    cwd: input.project.cwd,
    argv: invokePayload(
      input.project.packageManager,
      input.project.yarnMajor,
      input.project.payloadScript,
      ['run'],
    ),
    env: input.env,
  })

  if (db.ok && db.rows.some((row) => isDevRow(row))) halt(pushManagedMessage(input.target))
  if (db.ok && db.missingTable)
    info('No payload_migrations table yet: nothing has been applied here.')
  if (!db.ok) warn(`Could not read payload_migrations directly: ${db.error}`)

  const pending = statusRows
    ? statusRows.filter((row) => !row.ran).map((row) => row.name)
    : db.ok
      ? pendingFromRows([...repo.keys()], db.rows)
      : null
  if (!pending) {
    halt(
      'Could not tell which migrations are pending: neither migrate:status nor the database rows could be read. Nothing was applied.',
    )
  }

  const unknown = db.ok ? unknownFromRows([...repo.keys()], db.rows) : null
  const branch = branchMigrations(input.project, 'payload', dir, input.baseBranch)
  printPending(input.target.label, pending, branch)
  if (unknown && unknown.length > 0) {
    printNames(`${input.target.label} has run migrations this checkout does not have`, unknown)
    halt(
      `${input.target.label} records migrations that are not in ${dir}. They usually come from another branch that was applied before it merged. Merge that work into this branch, then rerun. Nothing was applied.`,
    )
  }
  if (!db.ok) {
    warn(
      `Without the database rows, Sandpiper cannot check whether ${input.target.label} is managed by dev push or has migrations this checkout lacks.`,
    )
    const typed = await typeToContinue(PHRASES.unchecked)
    if (!typed) cancel('Cancelled. Nothing was applied.')
  }
  if (pending.length === 0) {
    ok(`${input.target.label} is up to date. Nothing to apply.`)
    return null
  }

  await confirmUnmerged(
    input.project,
    input.gate,
    input.baseBranch,
    'payload',
    dir,
    pending,
    input.target.label,
  )
  await confirmOthers(pending, branch, input.target.label)
  return pending
}

async function textPending(
  input: {
    project: DetectedProject
    tool: 'prisma' | 'supabase'
    target: Target
    url: string
    env: NodeJS.ProcessEnv
    baseBranch: string | null
    gate: Gate | null
  },
  dir: string,
): Promise<string[] | null> {
  const built = statusCommand(input.project, input.tool, input.url)
  const ran = await streamCommand({
    cwd: input.project.cwd,
    argv: built.argv,
    env: input.env,
    echo: true,
  })
  if (ran.status > 128) halt('', ran.status)
  const parsed = ran.truncated
    ? null
    : input.tool === 'prisma'
      ? parsePrismaStatus(ran.output)
      : parseSupabaseStatus(ran.output)
  if (!parsed) halt('Could not read migration status, so nothing was applied.')

  const branch = branchMigrations(input.project, input.tool, dir, input.baseBranch)
  printPending(input.target.label, parsed.pending, branch)
  if (parsed.unknown.length > 0) {
    printNames(
      `${input.target.label} has run migrations this checkout does not have`,
      parsed.unknown,
    )
    halt(
      `${input.target.label} records migrations that are not in this checkout. They usually come from another branch that was applied before it merged. Merge that work into this branch, then rerun. Nothing was applied.`,
    )
  }
  if (parsed.pending.length === 0) {
    ok(`${input.target.label} is up to date. Nothing to apply.`)
    return null
  }
  await confirmUnmerged(
    input.project,
    input.gate,
    input.baseBranch,
    input.tool,
    dir,
    parsed.pending,
    input.target.label,
  )
  await confirmOthers(parsed.pending, branch, input.target.label)
  return parsed.pending
}

function branchMigrations(
  project: DetectedProject,
  tool: ToolId,
  dir: string,
  baseBranch: string | null,
): BranchSet {
  const baseRef = baseBranch ? `${project.config.remote}/${baseBranch}` : null
  if (!baseBranch || !baseRef) {
    return { names: null, reason: 'the base branch could not be fetched', base: null }
  }
  const branch = currentBranch(project.cwd)
  if (!branch) return { names: null, reason: 'the current branch could not be read', base: baseRef }
  if (branch === baseBranch || branch === 'main' || branch === 'master' || branch === 'HEAD') {
    return { names: null, reason: `you are on ${branch}, not a feature branch`, base: baseRef }
  }
  const sha = mergeBase(project.cwd, project.config.remote, baseBranch)
  if (!sha) return { names: null, reason: `no common history with ${baseRef}`, base: baseRef }
  const files = addedFiles(project.cwd, sha, dir)
  if (!files) return { names: null, reason: `no common history with ${baseRef}`, base: baseRef }
  return { names: namesFromAddedFiles(tool, dir, files), reason: null, base: baseRef }
}

async function confirmUnmerged(
  project: DetectedProject,
  gate: Gate | null,
  baseBranch: string | null,
  tool: ToolId,
  dir: string,
  pending: readonly string[],
  label: string,
): Promise<void> {
  if (!gate || gate.overridden || !gate.pr) return
  const refs: string[] = []
  if (
    gate.pr.headRefOid &&
    /^[0-9a-f]{40}$/i.test(gate.pr.headRefOid) &&
    hasCommit(project.cwd, gate.pr.headRefOid)
  ) {
    refs.push(gate.pr.headRefOid)
  }
  const baseRef = baseBranch ? `${project.config.remote}/${baseBranch}` : null
  if (baseRef && hasCommit(project.cwd, baseRef)) refs.push(baseRef)
  const files = refs.length === 0 ? null : await listMigrationIds(project.cwd, dir, tool)
  const extra =
    files === null
      ? [...pending]
      : pending.filter((name) => {
          const file = files.get(name)
          if (!file) return true
          return !refs.some((ref) => commitHasPath(project.cwd, ref, file))
        })
  if (extra.length === 0) return
  printNames('Pending but not in the merged pull request', extra)
  warn(
    files === null
      ? `Sandpiper could not read the merged commit for PR #${gate.pr.number}, so these have not been shown to be in that pull request.`
      : `These were added after PR #${gate.pr.number} merged, so they have not been reviewed or run by CI.`,
  )
  const typed = await typeToContinue(PHRASES.mergeGate)
  if (!typed) cancel(`Cancelled. Nothing was applied to ${label}.`)
}

async function confirmOthers(
  pending: readonly string[],
  branch: BranchSet,
  label: string,
): Promise<void> {
  const known = branch.names !== null
  const others = known ? pending.filter((name) => !branch.names?.includes(name)) : [...pending]
  if (others.length === 0) return
  warn(
    known
      ? `${others.length} pending migration(s) are not from this branch. Another branch's migrations have not been applied to ${label} yet; applying now runs them too.`
      : `Can't tell which pending migrations belong to this branch (${branch.reason}). Applying runs all ${others.length}.`,
  )
  const typed = await typeToContinue(PHRASES.others)
  if (!typed) cancel('Cancelled. Nothing was applied.')
}

function printPending(label: string, pending: readonly string[], branch: BranchSet): void {
  const branchSet = new Set(branch.names ?? [])
  printNames(`Pending on ${label}`, pending, (name) => {
    if (!branch.names) return ''
    return branchSet.has(name) ? 'this branch' : 'not from this branch'
  })
  if (branch.names && branch.base) {
    const pendingSet = new Set(pending)
    printNames(`Added by this branch vs ${branch.base}`, branch.names, (name) =>
      pendingSet.has(name) ? 'pending' : 'already applied',
    )
  } else {
    info(`Added by this branch: unknown, ${branch.reason!}`)
  }
}

function printNames(
  title: string,
  names: readonly string[],
  note?: (name: string) => string,
): void {
  console.log(`${title} (${names.length})`)
  if (names.length === 0) {
    info('none')
    return
  }
  for (const name of names) {
    const extra = note?.(name)
    info(extra ? `${name}  ${extra}` : name)
  }
}

async function mergeGate(cwd: string, label: string): Promise<Gate> {
  console.log(`\n${label} requires a merged pull request`)
  const branch = currentBranch(cwd)
  const found = branch
    ? fetchPullRequest(cwd, branch)
    : { unavailable: 'this checkout is not on a branch' }
  const pr = found.pr ?? null
  const problems = pr ? prProblems(pr) : [found.unavailable!]
  if (pr && problems.length === 0) {
    info(`PR #${pr.number}${pr.url ? ` ${pr.url}` : ''}`)
    ok(`PR #${pr.number} is merged and its checks passed`)
    return { pr, overridden: false }
  }
  if (pr) {
    info(`PR #${pr.number}${pr.url ? ` ${pr.url}` : ''}`)
    info(
      `State ${pr.state ?? 'unknown'}, merge state ${pr.mergeStateStatus ?? 'unknown'}, ${Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup.length : 0} check(s)`,
    )
  }
  for (const problem of problems) warn(problem)
  info(
    `${label} only takes migrations from a merged pull request with green checks. Run this from the pull request's branch after it merges.`,
  )
  const typed = await typeToContinue(PHRASES.mergeGate)
  if (!typed) cancel(`Cancelled. Nothing was applied to ${label}.`)
  warn(`Merge check skipped for ${label}.`)
  return { pr, overridden: true }
}

async function reportPayloadRows(
  project: DetectedProject,
  target: Target,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const dir = migrationsDirFor(project.config, 'payload')!
  const repo = await listMigrationIds(project.cwd, dir, 'payload')
  const db = await readMigrationRows({
    cwd: project.cwd,
    argv: invokePayload(project.packageManager, project.yarnMajor, project.payloadScript, ['run']),
    env,
  })
  if (!db.ok) {
    warn(`Could not read payload_migrations directly: ${db.error}`)
    return
  }
  if (db.rows.some((row) => isDevRow(row))) {
    warn(pushManagedMessage(target))
    return
  }
  if (db.missingTable) {
    info('No payload_migrations table yet: nothing has been applied here.')
    return
  }
  const unknown = unknownFromRows([...repo.keys()], db.rows)
  if (unknown.length > 0) {
    warn(`${target.label} has run migrations this checkout does not have:`)
    for (const name of unknown) info(name)
  }
}

function reportTextDrift(
  tool: 'prisma' | 'supabase',
  label: string,
  output: string,
  truncated: boolean,
): void {
  if (truncated) {
    warn('Status output was too large to check for migrations this checkout does not have.')
    return
  }
  const parsed = tool === 'prisma' ? parsePrismaStatus(output) : parseSupabaseStatus(output)
  if (!parsed) return
  if (parsed.unknown.length === 0) return
  warn(`${label} has run migrations this checkout does not have:`)
  for (const name of parsed.unknown) info(name)
}

function statusCommand(project: DetectedProject, tool: ToolId, url: string) {
  return buildCommand({
    packageManager: project.packageManager,
    yarnMajor: project.yarnMajor,
    script: null,
    tool,
    prismaMajor: project.prismaMajor,
    hasVarlock: project.hasVarlock,
    payloadScript: project.payloadScript,
    payloadVercelPostgres: project.payloadVercelPostgres,
    supabasePackage: project.supabasePackage,
    action: 'status',
    url,
  })
}

function commandTool(project: DetectedProject, selected: ToolId | null): ToolId | null {
  if (!project.script) return selected
  if (project.tools.includes('supabase')) return 'supabase'
  return null
}

function commandEnv(
  project: DetectedProject,
  url: string,
  extras: Record<string, string>,
  payloadChild: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url }
  if (project.config.dbEnvVar !== 'DATABASE_URL') env[project.config.dbEnvVar] = url
  for (const [key, value] of Object.entries(extras)) env[key] = value
  if (payloadChild) {
    env.DATABASE_URI = url
    if (project.payloadVercelPostgres) env.POSTGRES_URL = url
  }
  return env
}

function printConnection(dbEnvVar: string, key: string): void {
  ora().info(connectionLine(dbEnvVar, key))
  console.log('  Set on the command only. It overrides the schema value for this run.')
}

function pushManagedMessage(target: Target): string {
  return `${target.label} has a "dev" row with batch -1 in payload_migrations. Payload's dev mode pushed its schema straight into this database, so it is managed by push, not migrations. The first migration would collide with tables that already exist. Check that ${target.key} points at the database you meant.`
}
