import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const readdirControl = vi.hoisted(() => ({ skip: 0, fail: 0 }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (readdirControl.skip > 0) {
        readdirControl.skip -= 1
        return actual.readdir(...args)
      }
      if (readdirControl.fail > 0) {
        readdirControl.fail -= 1
        throw new Error('transient')
      }
      return actual.readdir(...args)
    },
  }
})

import * as gitApi from '../src/git.ts'
import {
  ghHandler,
  mergedPull,
  payloadTable,
  prismaText,
  rowsMarker,
  STAGING_SCHEMA,
  supabaseTable,
  toolSpawn,
} from './support/fixtures.ts'
import {
  askedMessages,
  expectExit,
  git,
  makeGitProject,
  makeProject,
  no,
  pick,
  runIn,
  SECRET_URL,
  typed,
  yes,
} from './support/harness.ts'

import type { ProjectOptions } from './support/harness.ts'
import type { SpawnCall, SpawnResult, SyncCall, SyncResult } from './support/state.ts'

const migration = 'export async function up() { return }\n'
const poolerSchema = `# @sensitive
DATABASE_URL_STAGING_UNPOOLED=postgresql://user:secret@db.example-pooler.com/app
`

async function payloadRepo(options: ProjectOptions = {}) {
  const repo = await makeGitProject({
    dependencies: { payload: '1.0.0', ...options.dependencies },
    installed: { payload: null, ...options.installed },
    scripts: options.scripts,
    sandpiper: options.sandpiper,
    files: options.files ?? {
      '.env.schema': STAGING_SCHEMA,
      'src/migrations/add_users.ts': migration,
    },
  })
  git(repo.cwd, ['push', '-u', 'origin', 'HEAD'])
  return repo
}

function pending(status: SpawnResult, rows?: SpawnResult): (call: SpawnCall) => SpawnResult {
  return toolSpawn({
    status,
    rows: rows ?? { status: 0, stdout: rowsMarker({ rows: [] }) },
    migrate: { status: 0 },
  })
}

describe('run and status edges', () => {
  it('halts when the selected target index is not in the list', async () => {
    const cwd = await makeProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    const result = await runIn(cwd, { answers: [pick('status'), pick('9')] })
    expect(result.text).toContain('The selected database is not available.')
    expectExit(result, 1)
  })

  it('prints resolve warnings and ignores drift when prisma names none', async () => {
    const repo = await makeGitProject({
      dependencies: { prisma: '7.1.0' },
      installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
      sandpiper: { extraEnvVars: ['SHADOW_URL'] },
      files: {
        '.env.schema': STAGING_SCHEMA,
        'prisma/migrations/20240101120000_init/migration.sql': 'select 1;\n',
      },
    })
    const result = await runIn(repo.cwd, {
      answers: [pick('status'), pick('0')],
      spawn: toolSpawn({ status: { status: 0, stdout: prismaText({ upToDate: true }) } }),
    })
    expect(result.text).toContain('No SHADOW_URL_STAGING')
    expect(result.text).toContain('Status completed.')
    expect(result.text).not.toContain('does not have')
  })
})

describe('migrate edges', () => {
  it('warns about a pooled URL and about a script whose tool is unknown', async () => {
    const drizzle = await makeGitProject({
      dependencies: { 'drizzle-kit': '1.0.0' },
      installed: { 'drizzle-kit': null },
      files: { '.env.schema': poolerSchema },
    })
    const pooled = await runIn(drizzle.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: () => ({ status: 0 }),
    })
    expect(pooled.text).toContain('looks like a pooled connection')
    expect(pooled.text).toContain('Migrations completed.')

    const scripted = await makeGitProject({
      scripts: { migrate: 'echo go' },
      dependencies: { prisma: '7.1.0', payload: '1.0.0' },
      installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n', payload: null },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    const unknown = await runIn(scripted.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: () => ({ status: 0 }),
    })
    expect(unknown.text).toContain('pending migrations will not be checked')
    expect(unknown.text).toContain('Migrations completed.')
  })

  it('continues after the unchecked phrase and treats a truncated payload status as unread', async () => {
    const { cwd } = await payloadRepo()
    const continued = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('unchecked'), typed('Staging')],
      spawn: pending(
        { status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) },
        { status: 1, stdout: 'no marker\n' },
      ),
      sync: ghHandler(),
    })
    expect(askedMessages().some((message) => message.includes('unchecked'))).toBe(true)
    expect(continued.text).toContain('Migrations completed.')

    const truncated = await runIn(cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: pending(
        { status: 0, stdoutBytes: 2 * 1024 * 1024 + 1 },
        { status: 0, stdout: rowsMarker({ rows: [{ name: 'add_users', batch: 1 }] }) },
      ),
    })
    expect(truncated.text).toContain('up to date')
  })

  it('halts a prisma status above 128 and a truncated prisma status', async () => {
    const repo = await makeGitProject({
      dependencies: { prisma: '7.1.0' },
      installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
      files: {
        '.env.schema': STAGING_SCHEMA,
        'prisma/migrations/20240101120000_init/migration.sql': 'select 1;\n',
      },
    })
    git(repo.cwd, ['push', '-u', 'origin', 'HEAD'])
    const signaled = await runIn(repo.cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: toolSpawn({ status: { status: 129, stdout: '' } }),
    })
    expectExit(signaled, 129)

    const truncated = await runIn(repo.cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: toolSpawn({ status: { status: 0, stdoutBytes: 2 * 1024 * 1024 + 1 } }),
    })
    expect(truncated.text).toContain('Could not read migration status, so nothing was applied.')
    expectExit(truncated, 1)
  })

  it('treats an unreadable added-file list as unknown history', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: (call) =>
        call.file === 'git' && call.args.includes('--diff-filter=A')
          ? { status: 1, stderr: 'diff failed' }
          : undefined,
    })
    expect(result.text).toContain('no common history')
    expect(result.text).toContain('Cancelled. Nothing was applied.')
  })

  it('asks again for commits that are not in the merged pull request', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const head = git(cwd, ['rev-parse', 'HEAD']).trim()
    const passed = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), yes, typed('Production')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler({ view: { status: 0, stdout: mergedPull({ headRefOid: head }) } }),
    })
    expect(passed.text).toContain('Migrations completed.')
    expect(askedMessages().some((message) => message.includes('skip merge check'))).toBe(false)

    const extra = await runIn(cwd, {
      answers: [
        pick('migrate'),
        pick('0'),
        typed('skip merge check'),
        typed('apply all'),
        yes,
        typed('Production'),
      ],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'ghost', ran: 'No' }]) }),
      sync: ghHandler({ view: { status: 0, stdout: mergedPull({ headRefOid: head }) } }),
    })
    expect(extra.text).toContain('ghost')
    expect(extra.text).toContain('Migrations completed.')
  })

  it('describes a pull request that is missing its url, state, and checks', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    git(cwd, ['checkout', '--detach'])
    const detached = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
    })
    expect(detached.text).toContain('not a branch with a pull request')
    expect(detached.text).toContain('Cancelled. Nothing was applied to Production.')

    const { cwd: nameless } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const unread = await runIn(nameless, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: (call) =>
        call.file === 'git' && call.args.includes('--abbrev-ref') && call.args.includes('HEAD')
          ? { status: 0, stdout: 'foo..bar\n' }
          : undefined,
    })
    expect(unread.text).toContain('this checkout is not on a branch')

    const { cwd: branch } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const sparse = await runIn(branch, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler({
        view: {
          status: 0,
          stdout: JSON.stringify({ number: 9, statusCheckRollup: null }),
        },
      }),
    })
    expect(sparse.text).toContain('State unknown')
    expect(sparse.text).toContain('merge state unknown')
    expect(sparse.text).toContain('0 check(s)')
    expect(sparse.text).not.toContain('https://')
  })

  it('passes the Supabase URL warning when a user script is selected', async () => {
    const repo = await makeGitProject({
      scripts: { migrate: 'echo go' },
      dependencies: { supabase: '1.0.0' },
      installed: { supabase: null },
      files: {
        '.env.schema': STAGING_SCHEMA,
        'supabase/migrations/20240101120000_init.sql': 'select 1;\n',
      },
    })
    git(repo.cwd, ['push', '-u', 'origin', 'HEAD'])
    const result = await runIn(repo.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: toolSpawn({
        status: { status: 0, stdout: supabaseTable([['20240101120000', '']]) },
        script: { status: 0 },
      }),
      sync: ghHandler(),
    })
    expect(result.text).toContain('This script is not passed the selected URL')
    expect(result.text).toContain('Migrations completed.')
  })
})

describe('generate edges', () => {
  it('skips the folder note when the directory already exists and continues on the base branch', async () => {
    const existing = await payloadRepo({
      files: { '.env.schema': STAGING_SCHEMA, 'src/migrations/index.ts': 'export {}\n' },
    })
    const noted = await runIn(existing.cwd, { answers: [pick('generate'), no] })
    expect(noted.text).not.toContain('The folder will be created')
    expect(noted.text).toContain('Cancelled.')

    const { cwd } = await payloadRepo()
    git(cwd, ['checkout', 'staging'])
    git(cwd, ['merge', '--ff-only', 'feature'])
    const continued = await runIn(cwd, {
      answers: [pick('generate'), yes, typed('bad name')],
    })
    expect(continued.text).toContain('You are on staging.')
    expect(continued.text).toContain('letters, numbers, underscores, or hyphens')
  })

  it('names an unreadable branch and a comparison that returns no count', async () => {
    const { cwd } = await payloadRepo()
    const unknown = await runIn(cwd, {
      answers: [pick('generate'), typed('bad name')],
      sync: (call) =>
        call.file === 'git' && call.args.includes('--abbrev-ref') && call.args.includes('HEAD')
          ? { status: 0, stdout: 'foo..bar\n' }
          : undefined,
    })
    expect(unknown.text).toContain('Branch: unknown')

    const uncounted = await runIn(cwd, {
      answers: [pick('generate'), yes, typed('bad name')],
      sync: (call) =>
        call.file === 'git' && call.args[0] === 'rev-list'
          ? { status: 1, stderr: 'no' }
          : undefined,
    })
    expect(uncounted.text).toContain('Could not compare')
    expect(askedMessages()).toContain('Continue without that check?')
  })

  it('halts when git status or git add fails', async () => {
    const { cwd } = await payloadRepo()
    const dirty = await runIn(cwd, {
      answers: [pick('generate'), yes],
      sync: (call) =>
        call.file === 'git' && call.args[0] === 'status' && call.args.includes('src/migrations')
          ? { error: Object.assign(new Error('status'), { code: 'EIO' }) }
          : undefined,
    })
    expect(dirty.text).toMatch(/EIO|Could not run git|Could not check/)
    expectExit(dirty, 1)

    const before = await runIn(cwd, {
      answers: [pick('generate'), yes],
      sync: (call: SyncCall): SyncResult | undefined => {
        if (call.file === 'git' && call.args[0] === 'status' && !call.args.includes('--')) {
          return { error: Object.assign(new Error('worktree'), { code: 'EIO' }) }
        }
        return undefined
      },
    })
    expect(before.text).toMatch(/Could not run git|worktree|EIO/)
    expectExit(before, 1)

    const created = await payloadRepo()
    const added = await runIn(created.cwd, {
      answers: [pick('generate'), typed('initial'), yes, yes, typed('chore: add')],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          const dir = join(created.cwd, 'src/migrations')
          writeFileSync(join(dir, 'initial.ts'), "export function up() { return 'select 1' }\n")
          writeFileSync(join(dir, 'index.ts'), 'export {}\n')
        }
        return { status: 0 }
      },
      sync: (call) =>
        call.file === 'git' && call.args[0] === 'add'
          ? { status: 1, stderr: 'pathspec failed\n' }
          : undefined,
    })
    expect(added.text).toContain('pathspec failed')
    expectExit(added, 1)

    const quietRepo = await payloadRepo()
    const quiet = await runIn(quietRepo.cwd, {
      answers: [pick('generate'), typed('initial'), yes, yes, typed('chore: add')],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          const dir = join(quietRepo.cwd, 'src/migrations')
          writeFileSync(join(dir, 'initial.ts'), "export function up() { return 'select 1' }\n")
          writeFileSync(join(dir, 'index.ts'), 'export {}\n')
        }
        return { status: 0 }
      },
      sync: (call) =>
        call.file === 'git' && call.args[0] === 'add'
          ? { status: 1, stderr: '   ', error: 'add exploded' }
          : undefined,
    })
    expect(quiet.text).toContain('Could not run git.')

    const fallbackRepo = await payloadRepo()
    const fallback = await runIn(fallbackRepo.cwd, {
      answers: [pick('generate'), typed('initial'), yes, yes, typed('chore: add')],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          const dir = join(fallbackRepo.cwd, 'src/migrations')
          writeFileSync(join(dir, 'initial.ts'), "export function up() { return 'select 1' }\n")
          writeFileSync(join(dir, 'index.ts'), 'export {}\n')
        }
        return { status: 0 }
      },
      sync: (call) =>
        call.file === 'git' && call.args[0] === 'add'
          ? { status: 1, stderr: '  ', stdout: '' }
          : undefined,
    })
    expect(fallback.text).toContain('git add failed.')
  })

  it('halts when the created files disappear and when commit fails without stderr', async () => {
    const { cwd } = await payloadRepo()
    const missing = await runIn(cwd, {
      answers: [
        pick('generate'),
        typed('initial'),
        {
          value: true,
          sideEffect: () => rmSync(join(cwd, 'src/migrations'), { recursive: true, force: true }),
        },
      ],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          const dir = join(cwd, 'src/migrations')
          writeFileSync(join(dir, 'initial.ts'), "export function up() { return 'select 1' }\n")
          writeFileSync(join(dir, 'index.ts'), 'export {}\n')
        }
        return { status: 0 }
      },
    })
    expect(missing.text).toContain('could not be found to commit')
    expectExit(missing, 1)

    const commit = await payloadRepo()
    const failed = await runIn(commit.cwd, {
      answers: [pick('generate'), typed('initial'), yes, yes, typed('chore: add')],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          const dir = join(commit.cwd, 'src/migrations')
          writeFileSync(join(dir, 'initial.ts'), "export function up() { return 'select 1' }\n")
          writeFileSync(join(dir, 'index.ts'), 'export {}\n')
        }
        return { status: 0 }
      },
      sync: (call) => {
        if (call.file === 'git' && call.args[0] === 'commit') return { status: 1, stderr: '   ' }
        return undefined
      },
    })
    expect(failed.text).toContain('git commit failed.')

    const erroredRepo = await payloadRepo()
    const errored = await runIn(erroredRepo.cwd, {
      answers: [pick('generate'), typed('initial'), yes, yes, typed('chore: add')],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          const dir = join(erroredRepo.cwd, 'src/migrations')
          writeFileSync(join(dir, 'initial.ts'), "export function up() { return 'select 1' }\n")
          writeFileSync(join(dir, 'index.ts'), 'export {}\n')
        }
        return { status: 0 }
      },
      sync: (call) =>
        call.file === 'git' && call.args[0] === 'commit'
          ? { status: 1, stderr: '', error: 'commit exploded' }
          : undefined,
    })
    expect(errored.text).toContain('Could not run git.')
  })

  it('ignores a migrations folder that disappears while Payload is creating it', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('generate'), typed('initial')],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          rmSync(join(cwd, 'src/migrations'), { recursive: true, force: true })
          writeFileSync(join(cwd, 'src/migrations'), 'not a directory')
        }
        return { status: 0 }
      },
    })
    expect(result.text).toContain('No schema changes detected')
    expect(existsSync(join(cwd, 'src/migrations'))).toBe(true)
  })

  it('leaves a folder that gained a file while the second listing failed', async () => {
    const repo = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    readdirControl.skip = 1
    readdirControl.fail = 1
    try {
      const result = await runIn(repo.cwd, {
        answers: [pick('generate'), yes, typed('initial')],
        spawn: (call) => {
          if (call.args.includes('migrate:create')) {
            writeFileSync(join(repo.cwd, 'src/migrations/initial.ts'), 'export {}\n')
          }
          return { status: 0 }
        },
      })
      expect(result.text).toContain('No schema changes detected')
      expect(existsSync(join(repo.cwd, 'src/migrations/initial.ts'))).toBe(true)
    } finally {
      readdirControl.skip = 0
      readdirControl.fail = 0
    }
  })

  it('warns with the fallback text when the comparison throws a non-error', async () => {
    const { cwd } = await payloadRepo()
    const spy = vi.spyOn(gitApi, 'fetchBaseBranch').mockImplementation(() => {
      throw 'comparison failed'
    })
    try {
      const result = await runIn(cwd, {
        answers: [pick('generate'), yes, typed('bad name')],
      })
      expect(result.text).toContain('Could not compare with origin/staging.')
      expect(result.text).toContain('letters, numbers, underscores, or hyphens')
    } finally {
      spy.mockRestore()
    }
  })

  it('commits when the new sha cannot be read and warns about a missing extra', async () => {
    const { cwd } = await payloadRepo({ sandpiper: { extraEnvVars: ['SHADOW_URL'] } })
    const committed = await runIn(cwd, {
      answers: [pick('generate'), typed('initial'), yes, yes, typed('chore: add'), no],
      spawn: (call) => {
        if (call.args.includes('migrate:create')) {
          const dir = join(cwd, 'src/migrations')
          writeFileSync(join(dir, 'initial.ts'), "export function up() { return 'select 1' }\n")
          writeFileSync(join(dir, 'index.ts'), 'export {}\n')
        }
        return { status: 0 }
      },
      sync: (call) =>
        call.file === 'git' && call.args.includes('--short')
          ? { status: 1, stderr: 'no' }
          : undefined,
    })
    expect(committed.text).toContain('Committed')
    expect(committed.text).toContain('chore: add')

    const warned = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
    })
    expect(warned.text).toContain('No SHADOW_URL_STAGING')
  })

  it('accepts a merged pull request that has no url', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const head = git(cwd, ['rev-parse', 'HEAD']).trim()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), no],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler({
        view: { status: 0, stdout: mergedPull({ url: undefined, headRefOid: head }) },
      }),
    })
    expect(result.text).toContain('is merged and its checks passed')
    expect(result.text).toContain('Cancelled.')
  })

  it('halts when the worktree cannot be read after types are generated', async () => {
    const { cwd } = await payloadRepo()
    let porcelain = 0
    const result = await runIn(cwd, {
      answers: [pick('generate')],
      sync: (call) => {
        if (
          call.file === 'git' &&
          call.args[0] === 'status' &&
          call.args[1] === '--porcelain' &&
          call.args.length === 2
        ) {
          porcelain += 1
          if (porcelain === 2) {
            return { error: Object.assign(new Error('later'), { code: 'EIO' }) }
          }
        }
        return undefined
      },
    })
    expect(result.text).toContain('Could not run git.')
    expectExit(result, 1)
  })
})
