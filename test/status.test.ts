import { describe, expect, it } from 'vitest'

import { rowsMarker, STAGING_SCHEMA, toolSpawn } from './support/fixtures.ts'
import {
  expectExit,
  makeProject,
  MASKED_URL,
  pick,
  runIn,
  SECRET_URL,
  spawnCommands,
} from './support/harness.ts'
import { getSpawnCalls } from './support/state.ts'

import type { ProjectOptions } from './support/harness.ts'

function project(options: ProjectOptions = {}): Promise<string> {
  return makeProject({
    dependencies: options.dependencies ?? { payload: '1.0.0' },
    installed: options.installed ?? { payload: null },
    scripts: options.scripts,
    sandpiper: options.sandpiper,
    files: options.files ?? {
      '.env.schema': STAGING_SCHEMA,
      'src/migrations/add_users.ts': 'export {}\n',
    },
  })
}

describe('showStatus', () => {
  it('completes on exit 0 and keeps the child exit code on failure', async () => {
    const ok = await runIn(
      await project({ scripts: { migrate: 'echo migrate' }, dependencies: {}, installed: {} }),
      {
        answers: [pick('status'), pick('0')],
        spawn: () => ({ status: 0, stdout: 'tool output\n' }),
      },
    )
    expect(ok.text).toContain('Status completed.')
    expect(ok.text).toContain('DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)')
    expect(ok.text).not.toContain(MASKED_URL)
    expect(ok.text).not.toContain('user:secret')
    expect(ok.text).toContain('Set on the command only.')
    expect(ok.text).toContain('That was Staging.')
    expectExit(ok, 0)

    const failed = await runIn(
      await project({ scripts: { migrate: 'echo migrate' }, dependencies: {}, installed: {} }),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 4, stdout: '' }) },
    )
    expect(failed.text).toContain('Command failed (exit 4).')
    expectExit(failed, 4)
  })

  it('reads payload rows when there is no user script', async () => {
    const dev = await runIn(await project(), {
      answers: [pick('status'), pick('0')],
      spawn: toolSpawn({
        status: { status: 0, stdout: '│ Name │ Batch │ Ran │\n│ add_users │ 1 │ Yes │\n' },
        rows: { status: 0, stdout: rowsMarker({ rows: [{ name: 'dev', batch: -1 }] }) },
      }),
    })
    expect(dev.text).toContain('has a "dev" row with batch -1')
    expect(dev.text).not.toContain('has run migrations this checkout does not have')
    expectExit(dev, 0)

    const missing = await runIn(await project(), {
      answers: [pick('status'), pick('0')],
      spawn: toolSpawn({
        rows: { status: 0, stdout: rowsMarker({ rows: [], missingTable: true }) },
      }),
    })
    expect(missing.text).toContain(
      'No payload_migrations table yet: nothing has been applied here.',
    )

    const unknown = await runIn(await project(), {
      answers: [pick('status'), pick('0')],
      spawn: toolSpawn({
        rows: { status: 0, stdout: rowsMarker({ rows: [{ name: 'stranger', batch: 2 }] }) },
      }),
    })
    expect(unknown.text).toContain('has run migrations this checkout does not have')
    expect(unknown.text).toContain('stranger')
    expectExit(unknown, 0)

    const failed = await runIn(await project(), {
      answers: [pick('status'), pick('0')],
      spawn: toolSpawn({ rows: { status: 1, stdout: 'no marker\n' } }),
    })
    expect(failed.text).toContain('Could not read payload_migrations directly')
    expectExit(failed, 0)
  })

  it('lists prisma and supabase drift, warns when output is truncated, and stays quiet when it cannot be parsed', async () => {
    const prisma = await runIn(
      await project({
        dependencies: { prisma: '7.1.0' },
        installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      {
        answers: [pick('status'), pick('0')],
        spawn: toolSpawn({
          status: {
            status: 0,
            stdout: 'missing from the local migrations directory:\n20230101120000_old\n',
          },
        }),
      },
    )
    expect(prisma.text).toContain('20230101120000_old')
    expect(spawnCommands().some((command) => command.includes('migration-rows-'))).toBe(false)

    const supabase = await runIn(
      await project({
        dependencies: { supabase: '1.0.0' },
        installed: { supabase: null },
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      {
        answers: [pick('status'), pick('0')],
        spawn: toolSpawn({
          status: { status: 0, stdout: '│ Local │ Remote │\n│  │ 20230303120000 │\n' },
        }),
      },
    )
    expect(supabase.text).toContain('20230303120000')

    const truncated = await runIn(
      await project({
        dependencies: { prisma: '7.1.0' },
        installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      {
        answers: [pick('status'), pick('0')],
        spawn: () => ({ status: 0, stdoutBytes: 2 * 1024 * 1024 + 8 }),
      },
    )
    expect(truncated.text).toContain('too large to check')
    expect(truncated.text).not.toContain('20230101120000_old')

    const silent = await runIn(
      await project({
        dependencies: { prisma: '7.1.0' },
        installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n' },
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: 'hello\n' }) },
    )
    expect(silent.text).not.toContain('has run migrations this checkout does not have')
  })

  it('prints the drizzle status warning and does not read rows or drift', async () => {
    const result = await runIn(
      await project({
        dependencies: { 'drizzle-kit': '1.0.0' },
        installed: { 'drizzle-kit': null },
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      { answers: [pick('status'), pick('0')], spawn: toolSpawn({}) },
    )
    expect(result.text).toContain('Drizzle has no database status command.')
    expect(spawnCommands().some((command) => command.includes('migration-rows-'))).toBe(false)
    expect(result.text).not.toContain('has run migrations this checkout does not have')
  })

  it('skips row reads and drift parsing when a user script is selected', async () => {
    const result = await runIn(
      await project({
        scripts: { migrate: 'payload migrate' },
        files: { '.env.schema': STAGING_SCHEMA, 'src/migrations/add_users.ts': 'export {}\n' },
      }),
      {
        answers: [pick('status'), pick('0')],
        spawn: () => ({
          status: 0,
          stdout: 'missing from the local migrations directory:\n20230101120000_old\n',
        }),
      },
    )
    expect(spawnCommands()[0]).toBe('pnpm exec -- payload migrate:status')
    expect(spawnCommands().some((command) => command.includes('migration-rows-'))).toBe(false)
    expect(result.text).not.toContain('has run migrations this checkout does not have')
    expect(result.text).toContain('Status completed.')
  })

  it('does not ask to apply or retype the name when the target is production', async () => {
    const result = await runIn(
      await project({
        scripts: { migrate: 'echo migrate' },
        dependencies: {},
        installed: {},
        files: {
          '.env.schema': `# @sensitive\nDATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}\n`,
        },
      }),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    expect(result.text).toContain('That was Production.')
    expect(result.text).not.toContain('That was Production at')
    expect(result.text).not.toContain('Apply migrations to production?')
    expect(result.text).not.toContain('Type Production to apply')
  })

  it('warns on a pooler host and puts the URL only on the child environment', async () => {
    const pooled = 'postgresql://user:secret@db.example-pooler.com/app'
    const result = await runIn(
      await project({
        dependencies: {
          payload: '1.0.0',
          '@payloadcms/db-vercel-postgres': '1.0.0',
        },
        sandpiper: { extraEnvVars: ['SHADOW_URL'], dbEnvVar: 'DB_URL' },
        files: {
          '.env.schema': `# @sensitive\nDB_URL_STAGING_UNPOOLED=${pooled}\nSHADOW_URL_STAGING=postgresql://user:secret@db.example/shadow\n`,
        },
      }),
      { answers: [pick('status'), pick('0')], spawn: toolSpawn({}) },
    )
    expect(getSpawnCalls()[0]?.env.DATABASE_URL).toBe(pooled)
    expect(getSpawnCalls()[0]?.env.DB_URL).toBe(pooled)
    expect(getSpawnCalls()[0]?.env.DATABASE_URI).toBe(pooled)
    expect(getSpawnCalls()[0]?.env.POSTGRES_URL).toBe(pooled)
    expect(getSpawnCalls()[0]?.env.SHADOW_URL).toBe('postgresql://user:secret@db.example/shadow')
    expect(result.text).toContain('looks like a pooled connection')
    expect(result.text).not.toContain('db.example-pooler.com')
    expect(result.text).not.toContain('user:secret')
  })

  it('does not print a resolved URL that masking does not change', async () => {
    const bare = 'postgresql://db.example/app'
    const result = await runIn(
      await project({
        scripts: { migrate: 'echo migrate' },
        dependencies: {},
        installed: {},
        files: { '.env.schema': `# @sensitive\nDATABASE_URL_STAGING_UNPOOLED=${bare}\n` },
      }),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    expect(result.text).toContain('DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)')
    expect(result.text).toContain('That was Staging.')
    expect(result.text).not.toContain(bare)
    expect(result.text).not.toContain('user:secret')
  })

  it('does not wrap a payload script in varlock and drops the cached graph', async () => {
    await runIn(
      await makeProject({
        scripts: { 'db:migrate': 'pnpm --silent payload migrate' },
        dependencies: { payload: '1.0.0', varlock: '1.0.0' },
        installed: { payload: null, varlock: null },
        bins: ['varlock', 'payload'],
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      {
        env: { ['__VARLOCK_ENV']: '{"config":{}}' },
        answers: [pick('status'), pick('0')],
        spawn: () => ({ status: 0, stdout: '' }),
      },
    )
    const command = spawnCommands()[0] ?? ''
    expect(command).toBe('pnpm exec -- payload migrate:status')
    expect(command).not.toContain('db:migrate')
    expect(command).not.toContain('varlock')
    expect(getSpawnCalls()[0]?.env['__VARLOCK_ENV']).toBeUndefined()
    expect(getSpawnCalls()[0]?.env.DATABASE_URL).toBe(SECRET_URL)
    expect(getSpawnCalls()[0]?.env.DATABASE_URI).toBe(SECRET_URL)
  })

  it('runs migrate:status through the payload script and sets both Payload URL variables', async () => {
    await runIn(
      await project({
        scripts: {
          payload: 'cross-env NODE_OPTIONS=--no-deprecation payload',
          'db:migrate': 'pnpm --silent payload migrate',
        },
        dependencies: {
          payload: '1.0.0',
          '@payloadcms/db-vercel-postgres': '1.0.0',
        },
        installed: { payload: null },
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    const command = spawnCommands()[0] ?? ''
    expect(command).toBe('pnpm run --silent payload -- migrate:status')
    expect(command).not.toContain('db:migrate')
    const env = getSpawnCalls()[0]?.env
    expect(env?.DATABASE_URI).toBe(SECRET_URL)
    expect(env?.POSTGRES_URL).toBe(SECRET_URL)
    expect(env?.DATABASE_URL).toBe(SECRET_URL)
  })

  it('sets DATABASE_URI on a payload apply script and leaves POSTGRES_URL alone without that adapter', async () => {
    const previous = process.env.POSTGRES_URL
    process.env.POSTGRES_URL = 'postgres://db.example/kept'
    try {
      await runIn(await project({ scripts: { migrate: 'payload migrate' } }), {
        env: { POSTGRES_URL: 'postgres://db.example/kept' },
        answers: [pick('status'), pick('0')],
        spawn: () => ({ status: 0, stdout: '' }),
      })
      const env = getSpawnCalls()[0]?.env
      expect(spawnCommands()[0]).toBe('pnpm exec -- payload migrate:status')
      expect(env?.DATABASE_URI).toBe(SECRET_URL)
      expect(env?.POSTGRES_URL).toBe('postgres://db.example/kept')
      expect(env?.DATABASE_URL).toBe(SECRET_URL)
    } finally {
      if (previous === undefined) delete process.env.POSTGRES_URL
      else process.env.POSTGRES_URL = previous
    }
  })
})
