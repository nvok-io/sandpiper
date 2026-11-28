import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { DEFAULT_CONFIG } from '../src/config.ts'
import {
  defaultMigrationsDir,
  guardDirs,
  idFromRepoPath,
  isDevRow,
  listMigrationIds,
  namesFromAddedFiles,
  parsePayloadStatus,
  parsePrismaStatus,
  parseSupabaseStatus,
  payloadMigrationName,
  pendingFromRows,
  unknownFromRows,
} from '../src/migrations.ts'
import { makeProject, tempDir, writeProject } from './support/harness.ts'

describe('migration folders', () => {
  it('uses the tool default unless migrationsDir is set', () => {
    expect(defaultMigrationsDir('payload')).toBe('src/migrations')
    expect(defaultMigrationsDir('prisma')).toBe('prisma/migrations')
    expect(defaultMigrationsDir('supabase')).toBe('supabase/migrations')
    expect(defaultMigrationsDir('drizzle')).toBeNull()
    expect(migrationsDir('payload')).toBe('src/migrations')
    expect(
      guardDirs({ ...DEFAULT_CONFIG, migrationsDir: 'db/migrations' }, null, ['prisma', 'drizzle']),
    ).toEqual(['db/migrations'])
  })

  it('guards one tool directory, or every default except Drizzle when the tool is unknown', () => {
    expect(guardDirs(DEFAULT_CONFIG, 'drizzle', ['drizzle'])).toEqual([])
    expect(guardDirs(DEFAULT_CONFIG, 'prisma', ['prisma', 'payload'])).toEqual([
      'prisma/migrations',
    ])
    expect(guardDirs(DEFAULT_CONFIG, null, ['payload', 'prisma', 'supabase', 'drizzle'])).toEqual([
      'src/migrations',
      'prisma/migrations',
      'supabase/migrations',
    ])
  })
})

describe('ids', () => {
  it('reads a payload file name, a prisma directory, and a supabase version', () => {
    expect(payloadMigrationName('index.ts')).toBeNull()
    expect(payloadMigrationName('add_users.ts')).toBe('add_users')
    expect(idFromRepoPath('payload', 'src/migrations', 'src/migrations/add_users.ts')).toBe(
      'add_users',
    )
    expect(idFromRepoPath('payload', 'src/migrations', 'src/migrations/nested/add.ts')).toBeNull()
    expect(
      idFromRepoPath(
        'prisma',
        'prisma/migrations',
        'prisma/migrations/20240101120000_init/migration.sql',
      ),
    ).toBe('20240101120000_init')
    expect(
      idFromRepoPath(
        'supabase',
        'supabase/migrations',
        'supabase/migrations/20240101120000_init.sql',
      ),
    ).toBe('20240101120000')
    expect(idFromRepoPath('drizzle', 'drizzle', 'drizzle/0001_init.sql')).toBeNull()
    expect(idFromRepoPath('payload', 'src/migrations', 'other/add_users.ts')).toBeNull()
  })

  it('collects names from added paths', () => {
    expect(
      namesFromAddedFiles('payload', 'src/migrations', [
        'src/migrations/add_users.ts',
        'src/migrations/index.ts',
        'src\\migrations\\other.ts',
      ]),
    ).toEqual(['add_users', 'other'])
  })

  it('lists files in a project and rejects a path outside it', async () => {
    const cwd = await makeProject()
    await writeProject(cwd, {
      'src/migrations/add_users.ts': 'export {}\n',
      'src/migrations/index.ts': 'export {}\n',
      'src/migrations/.hidden.ts': 'export {}\n',
      'prisma/migrations/20240101120000_init/migration.sql': 'select 1;\n',
      'prisma/migrations/notes.txt': 'skip\n',
      'supabase/migrations/20240101120000_init.sql': 'select 1;\n',
    })
    const payload = await listMigrationIds(cwd, 'src/migrations', 'payload')
    expect([...payload.keys()]).toEqual(['add_users'])
    const prisma = await listMigrationIds(cwd, 'prisma/migrations', 'prisma')
    expect([...prisma.keys()]).toEqual(['20240101120000_init'])
    const supabase = await listMigrationIds(cwd, 'supabase/migrations', 'supabase')
    expect([...supabase.keys()]).toEqual(['20240101120000'])
    const missing = await listMigrationIds(cwd, 'src/missing', 'payload')
    expect(missing.size).toBe(0)
    await expect(listMigrationIds(cwd, '../outside', 'payload')).rejects.toThrow(
      /outside the project/,
    )
  })
})

describe('status parsers', () => {
  it('parses a payload table, an empty notice, and unparseable text', () => {
    const table = ['│ Name │ Batch │ Ran │', '│ add_users │ 1 │ Yes │', '│ next │  │ No │'].join(
      '\n',
    )
    expect(parsePayloadStatus(`\u001b[32m${table}\u001b[0m`)).toEqual([
      { name: 'add_users', batch: 1, ran: true },
      { name: 'next', batch: null, ran: false },
    ])
    expect(parsePayloadStatus('No migrations found')).toEqual([])
    expect(parsePayloadStatus('hello')).toBeNull()
  })

  it('parses prisma pending, unknown, and up-to-date text', () => {
    expect(
      parsePrismaStatus(
        [
          'Following migrations have not yet been applied:',
          '20240101120000_init',
          '',
          'Database schema is up to date!',
        ].join('\n'),
      ),
    ).toEqual({ pending: ['20240101120000_init'], unknown: [] })
    expect(
      parsePrismaStatus('missing from the local migrations directory:\n20230101120000_old'),
    ).toEqual({
      pending: [],
      unknown: ['20230101120000_old'],
    })
    expect(
      parsePrismaStatus(
        'applied to the database but missing from the checkout:\n20230101120000_old',
      ),
    ).toEqual({
      pending: [],
      unknown: ['20230101120000_old'],
    })
    expect(parsePrismaStatus('not a status')).toBeNull()
  })

  it('parses a supabase local/remote table', () => {
    const text = [
      '│ Local │ Remote │',
      '│ 20240101120000 │ 20240101120000 │',
      '│ 20240202120000 │  │',
      '│  │ 20230303120000 │',
    ].join('\n')
    expect(parseSupabaseStatus(text)).toEqual({
      pending: ['20240202120000'],
      unknown: ['20230303120000'],
    })
    expect(parseSupabaseStatus('no table')).toBeNull()
  })
})

describe('database rows', () => {
  it('treats dev batch -1 as push-managed and drops it from pending and unknown', () => {
    expect(isDevRow({ name: 'dev', batch: -1 })).toBe(true)
    expect(isDevRow({ name: 'dev', batch: 1 })).toBe(false)
    const rows = [
      { name: 'dev', batch: -1 },
      { name: 'add_users', batch: 1 },
      { name: 'stranger', batch: 2 },
      { name: 'bad name', batch: 3 },
    ]
    expect(pendingFromRows(['add_users', 'next'], rows)).toEqual(['next'])
    expect(unknownFromRows(['add_users'], rows)).toEqual(['(unreadable name)', 'stranger'])
  })
})

function migrationsDir(tool: 'payload' | 'prisma' | 'supabase' | 'drizzle'): string | null {
  return defaultMigrationsDir(tool)
}

it('skips a prisma entry that is a file rather than a directory', async () => {
  const cwd = await tempDir()
  await mkdir(join(cwd, 'prisma/migrations'), { recursive: true })
  await writeFile(join(cwd, 'prisma/migrations/notes.txt'), 'file\n')
  const found = await listMigrationIds(cwd, 'prisma/migrations', 'prisma')
  expect(found.size).toBe(0)
})
