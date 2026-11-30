import { mkdir, readdir, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { invokePayload, invokeScript } from './command.ts'
import { executeCommand } from './execute.ts'
import {
  commitsBehind,
  currentBranch,
  fetchBaseBranch,
  gitInherit,
  hasUpstream,
  migrationsDirty,
  runGit,
  shortHead,
  stagedFiles,
  worktreeStatus,
} from './git.ts'
import { cancel, confirm, halt, info, ok, promptInput, warn } from './prompts.ts'
import { reviewSqlFile } from './review.ts'
import { shellOverrideWarnings } from './schema.ts'

import type { DetectedProject } from './project.ts'

/**
 * Runs Generate for a Payload project. It checks that the migration can be its own commit on a
 * current branch, regenerates types and the import map, runs `payload migrate:create`, shows the
 * new SQL for review, and offers to commit and push the migration on its own. No database is read
 * or written.
 *
 * It refuses when the project does not depend on `payload` or only uses the MongoDB adapter, when
 * other files are staged, when the branch is behind the base branch, or when the migrations folder
 * has uncommitted changes. A failed child step stops with that step's exit code. When the base
 * branch cannot be fetched or compared, it continues only after a confirm. When Payload finds no
 * schema change, no migration is created.
 */
export async function generate(project: DetectedProject): Promise<void> {
  if (!project.tools.includes('payload')) {
    halt('Generate is only available for Payload. This project does not depend on payload.')
  }
  const onlyMongo =
    project.adapters.length > 0 && project.adapters.every((name) => name === 'db-mongodb')
  if (onlyMongo) {
    halt(
      'This project only uses @payloadcms/db-mongodb. Mongo migrations are not generated from the schema; write them by hand, then use migrate.',
    )
  }

  const dir = project.config.migrationsDir ?? 'src/migrations'
  const folderExists = await directoryExists(project.cwd, dir)
  const existing = folderExists ? await directoryNames(project.cwd, dir) : []
  const first = existing.filter((name) => isMigrationFile(name)).length === 0

  console.log('\nPreflight')
  await refuseOtherStaged(
    project.cwd,
    'Unstage them (git restore --staged <file>) and rerun. Nothing has been written.',
  )
  if (first) {
    info(
      `${dir} has no migrations yet, so this will be the project's initial migration: it creates every table the config defines.`,
    )
    if (!folderExists) {
      info(
        'The folder will be created. If the Payload config sets db.migrationDir elsewhere, set "migrationsDir" in package.json under "sandpiper" to match first.',
      )
    }
    const proceed = await confirm('Continue and create the initial migration?', false)
    if (!proceed) cancel()
  }

  const branch = currentBranch(project.cwd)
  info(`Branch: ${branch ?? 'unknown'}`)
  let baseBranch = project.config.baseBranch
  try {
    info(`Fetching ${project.config.remote}/${baseBranch ?? 'staging'}...`)
    const fetched = fetchBaseBranch(project.cwd, project.config.remote, project.config.baseBranch)
    if (!fetched.ok) throw new Error(fetched.message)
    baseBranch = fetched.branch
    const behind = commitsBehind(project.cwd, project.config.remote, baseBranch)
    if (behind === null)
      throw new Error(`Could not compare with ${project.config.remote}/${baseBranch}.`)
    if (behind > 0) {
      halt(
        `This branch is ${behind} commit(s) behind ${project.config.remote}/${baseBranch}. Merge it in first so the latest snapshot in ${dir} is current; otherwise the new migration can repeat someone else's changes.`,
      )
    }
    ok(`Up to date with ${project.config.remote}/${baseBranch}`)
  } catch (error) {
    if (error instanceof Error && error.name === 'FlowStop') throw error
    warn(
      error instanceof Error
        ? error.message
        : `Could not compare with ${project.config.remote}/${baseBranch ?? 'staging'}.`,
    )
    const proceed = await confirm('Continue without that check?', false)
    if (!proceed) cancel()
  }

  if (branch && [baseBranch, 'main', 'master'].includes(branch)) {
    warn(`You are on ${branch}. Migrations normally go on the feature branch.`)
    const proceed = await confirm('Continue anyway?', false)
    if (!proceed) cancel()
  }

  const dirty = migrationsDirty(project.cwd, dir)
  if ('error' in dirty) halt(dirty.error)
  if (dirty.dirty) {
    halt(`${dir} already has uncommitted changes. Commit or discard them first.`)
  }

  for (const message of shellOverrideWarnings(
    project.config.dbEnvVar,
    project.config.schemaFile,
    process.env,
  )) {
    warn(message)
  }

  console.log('\nRegenerate types and import map')
  const before = worktreeStatus(project.cwd)
  if ('error' in before) halt(before.error)
  const beforeSet = new Set(before)
  await runGenerateStep(project, 'generate:types', ['generate:types'], project.hasGenerateTypes)
  await runGenerateStep(
    project,
    'generate:importmap',
    ['generate:importmap'],
    project.hasGenerateImportmap,
  )
  const after = worktreeStatus(project.cwd)
  if ('error' in after) halt(after.error)
  const generated = after.filter((line) => !beforeSet.has(line))
  if (generated.length > 0) {
    warn('Generated files changed. Commit them with the feature, not with the migration:')
    for (const line of generated) info(line)
  } else {
    ok('Types and import map already up to date')
  }

  console.log(first ? '\nCreate the initial migration' : '\nCreate migration')
  info(`Payload compares the config with the latest snapshot in ${dir}; no database is read.`)
  const name = first
    ? await requiredName(await promptInput('Migration name:', 'initial'), 'initial')
    : await optionalName(await promptInput('Migration name (blank for a timestamp only):'))

  let createdFolder = false
  if (!folderExists) {
    await mkdir(join(project.cwd, dir), { recursive: true })
    createdFolder = true
  }
  const filesBefore = new Set(await directoryNames(project.cwd, dir))
  const args = ['migrate:create', ...(name ? [name] : []), '--skip-empty']
  const code = await executeCommand({
    cwd: project.cwd,
    argv: invokePayload(project.packageManager, project.yarnMajor, project.payloadScript, args),
    env: process.env,
    announceSuccess: false,
  })
  const filesAfter = await directoryNames(project.cwd, dir).catch(() => [])
  const created = filesAfter.filter((file) => !filesBefore.has(file))
  if (createdFolder && created.length === 0) await removeIfEmpty(project.cwd, dir)
  if (code !== 0) halt('', code)

  const sqlFiles = created.filter((file) => isMigrationFile(file))
  if (sqlFiles.length === 0) {
    ok('No schema changes detected. Nothing to do.')
    return
  }

  for (const file of sqlFiles) {
    await reviewSqlFile(join(project.cwd, dir, file), `${dir}/${file}`)
  }
  await commitMigration(project, dir, created, { first })
}

async function runGenerateStep(
  project: DetectedProject,
  script: 'generate:types' | 'generate:importmap',
  payloadArgs: string[],
  hasScript: boolean,
): Promise<void> {
  const argv = hasScript
    ? invokeScript(project.packageManager, project.yarnMajor, script)
    : invokePayload(project.packageManager, project.yarnMajor, project.payloadScript, payloadArgs)
  const code = await executeCommand({
    cwd: project.cwd,
    argv,
    env: process.env,
    announceSuccess: false,
  })
  if (code !== 0) halt('', code)
}

async function commitMigration(
  project: DetectedProject,
  dir: string,
  created: readonly string[],
  options: { first: boolean },
): Promise<void> {
  console.log('\nCommit')
  await refuseOtherStaged(
    project.cwd,
    `The new files are already in ${dir}, uncommitted. Unstage the other files and commit this migration yourself. Do not rerun Generate; ${dir} is no longer clean.`,
  )

  const paths = [...created.map((file) => `${dir}/${file}`), `${dir}/index.ts`, `${dir}/index.js`]
  const unique = [...new Set(paths)]
  const existing: string[] = []
  for (const file of unique) {
    if (await fileExists(project.cwd, file)) existing.push(file)
  }
  if (existing.length === 0) halt('The migration files could not be found to commit.')
  for (const file of existing) info(file)

  const commit = await confirm('Commit these files as their own commit?', true)
  if (!commit) {
    info('Skipped. Commit them yourself before applying anywhere.')
    return
  }

  const message = await promptInput('Commit message:', project.config.commitMessage)
  const finalMessage = message || project.config.commitMessage
  const added = runGit(project.cwd, ['add', '--', ...existing])
  if (added.error || added.status !== 0) {
    halt(added.stderr.trim() || added.error || 'git add failed.')
  }
  const committed = runGit(project.cwd, ['commit', '--quiet', '-m', finalMessage])
  if (committed.error || committed.status !== 0) {
    halt(committed.stderr.trim() || committed.error || 'git commit failed.')
  }
  const sha = shortHead(project.cwd)
  ok(`Committed ${sha ?? ''} ${finalMessage}`.trim())

  const push = await confirm('Push this branch now?', true)
  if (push) {
    const args = hasUpstream(project.cwd) ? ['push'] : ['push', '-u', project.config.remote, 'HEAD']
    const code = gitInherit(project.cwd, args)
    if (code === 0) ok('Pushed. CI will run every migration against a fresh database.')
    else warn('Push failed. Push this branch before relying on CI.')
  }

  console.log('\nNext')
  info(
    'Wait for CI to pass, then run Sandpiper against staging (or your first non-production database) before merging.',
  )
  if (options.first) {
    info(
      'The initial migration creates every table, so it only applies cleanly to an empty database. A database that dev mode pushed to already has the tables, and apply refuses those.',
    )
  }
}

async function requiredName(value: string, fallback: string): Promise<string> {
  // `fallback` is a non-empty name, so optionalName does not return null.
  return (await optionalName(value || fallback))!
}

async function optionalName(value: string): Promise<string | null> {
  if (!value) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) {
    halt('Migration names must be letters, numbers, underscores, or hyphens.')
  }
  return value
}

async function directoryExists(cwd: string, dir: string): Promise<boolean> {
  try {
    return (await stat(join(cwd, dir))).isDirectory()
  } catch {
    return false
  }
}

async function directoryNames(cwd: string, dir: string): Promise<string[]> {
  return readdir(join(cwd, dir))
}

async function fileExists(cwd: string, file: string): Promise<boolean> {
  try {
    return (await stat(join(cwd, file))).isFile()
  } catch {
    return false
  }
}

function isMigrationFile(name: string): boolean {
  return !name.startsWith('.') && /\.(ts|js)$/.test(name) && !/^index\.(ts|js)$/.test(name)
}

async function refuseOtherStaged(cwd: string, next: string): Promise<void> {
  const staged = stagedFiles(cwd)
  if ('error' in staged) halt(staged.error)
  if (staged.length === 0) return
  warn('Other files are already staged; the migration must be its own commit.')
  for (const file of staged) info(file)
  halt(next)
}

async function removeIfEmpty(cwd: string, dir: string): Promise<void> {
  try {
    const entries = await readdir(join(cwd, dir))
    if (entries.length === 0) await rmdir(join(cwd, dir))
  } catch {
    // Leaving an empty folder behind is harmless.
  }
}
