import { describe, expect, it } from 'vitest'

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
  commitFile,
  expectExit,
  git,
  gitCommands,
  makeGitProject,
  no,
  OP_REF,
  pick,
  runIn,
  SECRET_URL,
  spawnCommands,
  syncFiles,
  trackFeature,
  typed,
  yes,
} from './support/harness.ts'
import { getSpawnCalls } from './support/state.ts'

import type { ProjectOptions } from './support/harness.ts'
import type { SpawnResult } from './support/state.ts'

const migration = 'export async function up() { return }\n'

async function payloadRepo(options: ProjectOptions & { track?: boolean } = {}) {
  const repo = await makeGitProject({
    dependencies: options.dependencies ?? { payload: '1.0.0' },
    installed: options.installed ?? { payload: null },
    scripts: options.scripts,
    sandpiper: options.sandpiper,
    files: options.files ?? {
      '.env.schema': STAGING_SCHEMA,
      'src/migrations/add_users.ts': migration,
    },
  })
  if (options.track !== false) trackFeature(repo.cwd)
  return repo
}

function pending(
  status: SpawnResult,
  rows: SpawnResult = { status: 0, stdout: rowsMarker({ rows: [] }) },
) {
  return toolSpawn({ status, rows, migrate: { status: 0 } })
}

describe('migrate order', () => {
  it('cancels the merge gate before resolving an op reference', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `DATABASE_URL_PRODUCTION_UNPOOLED=${OP_REF}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
    })
    expect(result.text).toContain('Production requires a merged pull request')
    expect(result.text).toContain('Cancelled. Nothing was applied to Production.')
    expect(syncFiles()).not.toContain('op')
    expect(spawnCommands()).toEqual([])
    expectExit(result, 0)
  })

  it('skips the gate when Production sets requiresMerge false, and still asks the production question', async () => {
    const { cwd } = await payloadRepo({
      sandpiper: { targets: { Production: { key: 'PROD_URL', requiresMerge: false } } },
      files: {
        '.env.schema': `# @sensitive\nPROD_URL=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), no],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'Yes' }]) }),
    })
    expect(result.text).not.toContain('requires a merged pull request')
    expect(result.text).toContain('Production is up to date')
    expect(askedMessages()).not.toContain('Apply migrations to production?')
  })

  it('does not ask the production question for another label, even with requiresMerge', async () => {
    const { cwd } = await payloadRepo({
      sandpiper: { targets: { Staging: { key: 'STAGE_URL', requiresMerge: true } } },
      files: {
        '.env.schema': `# @sensitive\nSTAGE_URL=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      sync: (call) =>
        call.file === 'gh' ? { status: 1, stderr: 'no pull requests found' } : undefined,
    })
    expect(result.text).toContain('Staging requires a merged pull request')
    expect(result.text).toContain('no pull request found for feature')
    expect(askedMessages()).not.toContain('Apply migrations to production?')
    expect(result.text).toContain('Cancelled. Nothing was applied to Staging.')
  })

  it('warns and continues when the base branch cannot be fetched, and drizzle does not fetch', async () => {
    const payload = await payloadRepo({ track: false })
    git(payload.cwd, ['remote', 'remove', 'origin'])
    const warned = await runIn(payload.cwd, {
      answers: [pick('migrate'), pick('0'), typed('apply all'), typed('Staging')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler(),
    })
    expect(warned.text).toContain('Pending migrations cannot be matched to this branch.')
    expect(warned.text).toContain('the base branch could not be fetched')

    const drizzle = await makeGitProject({
      dependencies: { 'drizzle-kit': '1.0.0' },
      installed: { 'drizzle-kit': null },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    const skipped = await runIn(drizzle.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: toolSpawn({}),
      sync: ghHandler(),
    })
    expect(skipped.text).toContain(
      'Drizzle has no pending-migration list, so that check is skipped.',
    )
    expect(skipped.text).not.toContain('Pending migrations cannot be matched')
    expect(gitCommands().filter((args) => args[0] === 'fetch')).toEqual([])
  })
})

describe('payload pending', () => {
  it('halts with a status exit above 128 and prints nothing further', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: () => ({ status: 129, stdout: '' }),
    })
    expectExit(result, 129)
    expect(result.text).not.toContain('Nothing was applied')
    expect(spawnCommands().some((command) => command.includes('migration-rows-'))).toBe(false)
  })

  it('falls through an unparseable status table to the database rows', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: pending(
        { status: 0, stdout: 'not a table\n' },
        { status: 0, stdout: rowsMarker({ rows: [] }) },
      ),
      sync: ghHandler(),
    })
    expect(result.text).toContain(
      'Could not read the migrate:status table; working from the database rows.',
    )
    expect(result.text).toContain('Migrations completed.')
  })

  it('halts when the status table and the rows are both unreadable', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: toolSpawn({
        status: { status: 0, stdout: 'not a table\n' },
        rows: { status: 2, stdout: 'nope\n' },
      }),
    })
    expect(result.text).toContain('neither migrate:status nor the database rows could be read')
    expect(spawnCommands().some((command) => command.endsWith('payload migrate'))).toBe(false)
    expectExit(result, 1)
  })

  it('halts on a dev row and does not spawn migrate', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: pending(
        { status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) },
        { status: 0, stdout: rowsMarker({ rows: [{ name: 'dev', batch: -1 }] }) },
      ),
    })
    expect(result.text).toContain('batch -1')
    expect(
      spawnCommands().filter(
        (command) => command.includes('migrate') && !command.includes('migrate:status'),
      ),
    ).toEqual([])
    expectExit(result, 1)
  })

  it('continues when the migrations table is missing', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: pending(
        { status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) },
        { status: 0, stdout: rowsMarker({ rows: [], missingTable: true }) },
      ),
      sync: ghHandler(),
    })
    expect(result.text).toContain('No payload_migrations table yet')
    expect(result.text).toContain('Migrations completed.')
  })

  it('asks for unchecked when the rows cannot be read, and a wrong phrase cancels', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending(
        { status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) },
        { status: 1, stdout: 'no marker\n' },
      ),
    })
    expect(result.text).toContain('Could not read payload_migrations directly')
    expect(result.text).not.toContain('batch -1')
    expect(askedMessages().some((message) => message.includes('unchecked'))).toBe(true)
    expect(result.text).toContain('Cancelled. Nothing was applied.')
    expectExit(result, 0)
  })

  it('lists unknown names and applies nothing', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: pending(
        { status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) },
        { status: 0, stdout: rowsMarker({ rows: [{ name: 'stranger', batch: 4 }] }) },
      ),
    })
    expect(result.text).toContain('stranger')
    expect(result.text).toContain('Nothing was applied.')
    expectExit(result, 1)
  })

  it('returns before the production question when the target is up to date', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('skip merge check')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'Yes' }]) }),
      sync: (call) =>
        call.file === 'gh' ? { status: 1, stderr: 'no pull requests found' } : undefined,
    })
    expect(result.text).toContain('Production is up to date. Nothing to apply.')
    expect(askedMessages()).not.toContain('Apply migrations to production?')
    expect(
      spawnCommands().some((command) => /\bmigrate$/.test(command) || command.endsWith(' migrate')),
    ).toBe(false)
  })
})

describe('branch set and confirmation', () => {
  it('lists this branch without asking to apply all', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': STAGING_SCHEMA,
        'src/migrations/add_users.ts': migration,
        'src/migrations/done.ts': migration,
      },
    })
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('  Staging  ')],
      spawn: pending({
        status: 0,
        stdout: payloadTable([
          { name: 'add_users', ran: 'No' },
          { name: 'done', ran: 'Yes' },
        ]),
      }),
      sync: ghHandler(),
    })
    expect(result.text).toContain('add_users  this branch')
    expect(result.text).toContain('done  already applied')
    expect(result.text).toContain('add_users  pending')
    expect(askedMessages().some((message) => message.includes('apply all'))).toBe(false)
    expect(result.text).toContain('Migrations completed.')
  })

  it('requires apply all for a pending name from another branch', async () => {
    const { cwd } = await payloadRepo()
    git(cwd, ['checkout', 'staging'])
    await commitFile(cwd, 'src/migrations/old.ts', migration, 'old')
    git(cwd, ['push', 'origin', 'staging'])
    git(cwd, ['checkout', 'feature'])
    git(cwd, ['merge', 'staging', '-m', 'merge staging'])
    const cancelled = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({
        status: 0,
        stdout: payloadTable([
          { name: 'add_users', ran: 'No' },
          { name: 'old', ran: 'No' },
        ]),
      }),
    })
    expect(cancelled.text).toContain('old  not from this branch')
    expect(cancelled.text).toContain('Cancelled. Nothing was applied.')
    expectExit(cancelled, 0)
  })

  it('requires apply all on main, master, HEAD, an unreadable branch, and an unrelated history', async () => {
    const reasons: Array<{ name: string; prepare: (cwd: string) => void; reason: RegExp }> = [
      {
        name: 'main',
        prepare: (cwd) => {
          git(cwd, ['checkout', 'main'])
          git(cwd, ['merge', '--ff-only', 'feature'])
        },
        reason: /you are on main/,
      },
      {
        name: 'master',
        prepare: (cwd) => {
          git(cwd, ['checkout', '-b', 'master'])
        },
        reason: /you are on master/,
      },
      {
        name: 'HEAD',
        prepare: (cwd) => git(cwd, ['checkout', '--detach']),
        reason: /you are on HEAD/,
      },
    ]
    for (const spec of reasons) {
      const { cwd } = await payloadRepo()
      spec.prepare(cwd)
      const result = await runIn(cwd, {
        answers: [pick('migrate'), pick('0'), typed('nope')],
        spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      })
      expect(result.text).toMatch(spec.reason)
      expect(askedMessages().some((message) => message.includes('apply all'))).toBe(true)
    }

    const unrelated = await payloadRepo({ files: { '.env.schema': STAGING_SCHEMA } })
    git(unrelated.cwd, ['checkout', '--orphan', 'unrelated'])
    git(unrelated.cwd, ['add', '-A'])
    git(unrelated.cwd, ['commit', '-m', 'orphan'])
    await commitFile(unrelated.cwd, 'src/migrations/add_users.ts', migration)
    const orphan = await runIn(unrelated.cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
    })
    expect(orphan.text).toContain('no common history')

    const { cwd } = await payloadRepo()
    const long = `f${'a'.repeat(180)}`
    git(cwd, ['checkout', '-b', long])
    const unreadable = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
    })
    expect(unreadable.text).toContain('the current branch could not be read')
  })
})

describe('prisma, supabase, and the apply', () => {
  it('halts prisma drift and an unparseable status without an unchecked phrase', async () => {
    const drift = await makeGitProject({
      dependencies: { prisma: '7.1.0' },
      installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
      files: {
        '.env.schema': STAGING_SCHEMA,
        'prisma/migrations/20240101120000_init/migration.sql': 'select 1;\n',
      },
    })
    trackFeature(drift.cwd)
    const halted = await runIn(drift.cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: toolSpawn({
        status: { status: 0, stdout: prismaText({ unknown: ['20230101120000_old'] }) },
      }),
    })
    expect(halted.text).toContain('20230101120000_old')
    expect(halted.text).toContain('Nothing was applied.')
    expect(askedMessages().some((message) => message.includes('unchecked'))).toBe(false)

    const unreadable = await runIn(drift.cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: toolSpawn({ status: { status: 0, stdout: 'not a status\n' } }),
    })
    expect(unreadable.text).toContain('Could not read migration status, so nothing was applied.')
  })

  it('applies a supabase pending migration from this branch', async () => {
    const repo = await makeGitProject({
      dependencies: { supabase: '1.0.0' },
      installed: { supabase: null },
      files: {
        '.env.schema': STAGING_SCHEMA,
        'supabase/migrations/20240101120000_init.sql': 'select 1;\n',
      },
    })
    trackFeature(repo.cwd)
    const result = await runIn(repo.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: toolSpawn({
        status: { status: 0, stdout: supabaseTable([['20240101120000', '']]) },
        migrate: { status: 0 },
      }),
      sync: ghHandler(),
    })
    expect(result.text).toContain('this branch')
    expect(result.text).toContain('Migrations completed.')
    expect(result.text).toContain('Status after applying')
    expectExit(result, 0)
  })

  it('returns before the production question when prisma is up to date', async () => {
    const repo = await makeGitProject({
      dependencies: { prisma: '7.1.0' },
      installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'prisma/migrations/20240101120000_init/migration.sql': 'select 1;\n',
      },
    })
    trackFeature(repo.cwd)
    const result = await runIn(repo.cwd, {
      answers: [pick('migrate'), pick('0'), typed('skip merge check')],
      spawn: toolSpawn({ status: { status: 0, stdout: prismaText({ upToDate: true }) } }),
      sync: (call) =>
        call.file === 'gh' ? { status: 1, stderr: 'no pull requests found' } : undefined,
    })
    expect(result.text).toContain('Production is up to date. Nothing to apply.')
    expect(askedMessages()).not.toContain('Apply migrations to production?')
  })

  it('names the check when a pull request exists but is not green', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'Yes' }]) }),
      sync: ghHandler({
        view: {
          status: 0,
          stdout: mergedPull({
            state: 'OPEN',
            statusCheckRollup: [
              { __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS', conclusion: null },
            ],
          }),
        },
      }),
    })
    expect(result.text).toContain('PR #42 is open, not merged')
    expect(result.text).toContain('State OPEN')
    expect(result.text).toContain('ci (in_progress)')
    expect(result.text).toContain('Cancelled. Nothing was applied to Production.')
  })

  it('asks for the production confirmation and the typed label before spawning', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    const declined = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('skip merge check'), no],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: (call) =>
        call.file === 'gh' ? { status: 1, stderr: 'no pull requests found' } : undefined,
    })
    expect(askedMessages()).toContain('Apply migrations to production?')
    expect(declined.text).toContain('Cancelled.')
    expect(spawnCommands().some((command) => command.endsWith('payload migrate'))).toBe(false)

    const mistyped = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('skip merge check'), yes, typed('production')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: (call) =>
        call.file === 'gh' ? { status: 1, stderr: 'no pull requests found' } : undefined,
    })
    expect(mistyped.text).toContain('Cancelled.')
    expect(spawnCommands().filter((command) => command.endsWith('payload migrate'))).toEqual([])
  })

  it('spawns migrate without printing argv, records the result, and reruns status', async () => {
    const { cwd } = await payloadRepo()
    const applied = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler(),
    })
    expect(applied.text).toContain('sandpiper apply |')
    expect(applied.text).toContain('| applied | add_users |')
    expect(applied.text).toContain('Recorded on PR #42.')
    expect(applied.text).toContain('Status after applying')
    expect(applied.text).not.toContain(SECRET_URL)
    expectExit(applied, 0)

    const failed = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: toolSpawn({
        status: { status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) },
        migrate: { status: 7 },
      }),
      sync: ghHandler({ comment: { status: 1, stderr: 'comment failed' } }),
    })
    expect(failed.text).toContain('| failed |')
    expect(failed.text).toMatch(/Paste the line above/)
    expect(failed.text).not.toContain('Status after applying')
    expectExit(failed, 7)
  })

  it('keeps exit 0 when the follow-up status fails, and skips it when the tool is unknown', async () => {
    const { cwd } = await payloadRepo()
    const warned = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: (call) => {
        const args = call.args
        if (args.some((arg) => arg.includes('migration-rows-'))) {
          return { status: 0, stdout: rowsMarker({ rows: [] }) }
        }
        if (args.includes('migrate:status')) {
          const statuses = getSpawnCalls().filter((entry) => entry.args.includes('migrate:status'))
          if (statuses.length > 1) return { status: 5, stdout: '' }
          return { status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }
        }
        return { status: 0 }
      },
      sync: ghHandler(),
    })
    expect(warned.text).toContain('Status after applying failed (exit 5).')
    expectExit(warned, 0)

    const script = await makeGitProject({
      scripts: { migrate: 'echo migrate' },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    const skipped = await runIn(script.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: () => ({ status: 0, stdout: '' }),
      sync: ghHandler(),
    })
    expect(skipped.text).toContain('pending migrations will not be checked')
    expect(skipped.text).toContain('did not run status again')
    expectExit(skipped, 0)
  })

  it('checks pending when a script belongs to exactly one tool', async () => {
    const one = await makeGitProject({
      scripts: { 'db:migrate': 'prisma migrate deploy' },
      dependencies: { prisma: '7.1.0' },
      installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
      files: {
        '.env.schema': STAGING_SCHEMA,
        'prisma/migrations/20240101120000_init/migration.sql': 'select 1;\n',
      },
    })
    trackFeature(one.cwd)
    const checked = await runIn(one.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: toolSpawn({
        status: { status: 0, stdout: prismaText({ pending: ['20240101120000_init'] }) },
        migrate: { status: 0 },
      }),
      sync: ghHandler(),
    })
    expect(checked.text).not.toContain('cannot tell which tool')
    const probe = getSpawnCalls().find((call) => call.args.includes('status'))
    const migrate = getSpawnCalls().find((call) => call.args.includes('--silent'))
    expect(probe?.env.DATABASE_URL).toBe(SECRET_URL)
    expect(migrate?.env.DATABASE_URL).toBe(SECRET_URL)

    const many = await makeGitProject({
      scripts: { migrate: 'echo migrate' },
      dependencies: { prisma: '7.1.0', payload: '1.0.0' },
      installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n', payload: null },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    const unchecked = await runIn(many.cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: () => ({ status: 0 }),
      sync: ghHandler(),
    })
    expect(unchecked.text).toContain('cannot tell which tool')
  })

  it('sets DATABASE_URI on the payload status probe even when the migrate script does not', async () => {
    const { cwd } = await payloadRepo({ scripts: { 'db:migrate': 'payload migrate' } })
    await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('Staging')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler(),
    })
    const probe = getSpawnCalls().find((call) => call.args.includes('migrate:status'))
    const applied = getSpawnCalls().find((call) => call.args.includes('--silent'))
    expect(probe?.env.DATABASE_URI).toBe(SECRET_URL)
    expect(applied?.args).toContain('db:migrate')
    expect(applied?.env.DATABASE_URI).toBe(SECRET_URL)
    expect(applied?.env.DATABASE_URL).toBe(SECRET_URL)
  })
})

describe('unmerged commits', () => {
  it('asks again when a pending file is in neither the merged head nor the base', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
      },
    })
    const head = git(cwd, ['rev-parse', 'HEAD']).trim()
    await commitFile(cwd, 'src/migrations/add_users.ts', migration)
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler({ view: { status: 0, stdout: mergedPull({ headRefOid: head }) } }),
    })
    expect(result.text).toContain('PR #42 is merged and its checks passed')
    expect(result.text).toContain('added after PR #42 merged')
    expect(result.text).toContain('Cancelled. Nothing was applied to Production.')
    expectExit(result, 0)
  })

  it('says the merged commit could not be read when that commit and the base are both missing', async () => {
    const { cwd } = await payloadRepo({
      files: {
        '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        'src/migrations/add_users.ts': migration,
      },
    })
    git(cwd, ['remote', 'remove', 'origin'])
    const result = await runIn(cwd, {
      answers: [pick('migrate'), pick('0'), typed('nope')],
      spawn: pending({ status: 0, stdout: payloadTable([{ name: 'add_users', ran: 'No' }]) }),
      sync: ghHandler({ view: { status: 0, stdout: mergedPull() } }),
    })
    expect(result.text).toContain('could not read the merged commit')
    expect(result.text).toContain('Cancelled. Nothing was applied to Production.')
  })
})
