import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { buildCommand } from '../src/command.ts'
import { parseSandpiperConfig } from '../src/config.ts'
import { FlowStop } from '../src/errors.ts'
import { executeCommand, streamCommand } from '../src/execute.ts'
import { applyLogLine, fetchPullRequest, prProblems, recordApply } from '../src/github.ts'
import { maskUri, poolerWarning, publicHost, sanitizeDisplay } from '../src/mask.ts'
import {
  defaultMigrationsDir,
  idFromRepoPath,
  listMigrationIds,
  migrationsDirFor,
  parsePayloadStatus,
  parsePrismaStatus,
  parseSupabaseStatus,
  safeMigrationName,
} from '../src/migrations.ts'
import { readMigrationRows } from '../src/payload-rows.ts'
import { typeToContinue } from '../src/prompts.ts'
import { reviewSqlFile } from '../src/review.ts'
import {
  capture,
  makeGitProject,
  MASKED_URL,
  SECRET_URL,
  setPlatform,
  tempDir,
  typed,
  writeProject,
} from './support/harness.ts'
import { onSpawn, onSync, setAnswers } from './support/state.ts'

import type { PullRequest } from '../src/github.ts'

const cwd = '/tmp'

type CommandInput = Parameters<typeof buildCommand>[0]

function commandInput(overrides: Partial<CommandInput> = {}): CommandInput {
  return {
    packageManager: 'pnpm',
    yarnMajor: null,
    script: null,
    tool: 'prisma',
    prismaMajor: 7,
    hasVarlock: false,
    payloadScript: null,
    payloadVercelPostgres: false,
    supabasePackage: false,
    action: 'status',
    url: SECRET_URL,
    ...overrides,
  }
}

describe('closed switches', () => {
  it('throws from each unreachable package-manager and tool arm', () => {
    const invalidManager = 'pip' as CommandInput['packageManager']
    expect(() => buildCommand(commandInput({ tool: 'other' as CommandInput['tool'] }))).toThrow(
      /Unexpected value: other/,
    )
    expect(() =>
      buildCommand(
        commandInput({
          packageManager: invalidManager,
          script: { name: 'migrate', command: 'echo migrate' },
        }),
      ),
    ).toThrow(/Unexpected value: pip/)
    expect(() => buildCommand(commandInput({ packageManager: invalidManager }))).toThrow(
      /Unexpected value: pip/,
    )
    expect(() =>
      buildCommand(commandInput({ packageManager: invalidManager, hasVarlock: true })),
    ).toThrow(/Unexpected value: pip/)
  })

  it('treats a missing script body as empty when deciding the Supabase warning', () => {
    const built = buildCommand(
      commandInput({
        script: { name: 'migrate', command: undefined as unknown as string },
        tool: 'prisma',
        supabasePackage: false,
      }),
    )
    expect(built.warnings).toEqual([])
    expect(built.argv[0]).toBe('pnpm')
  })
})

describe('config edges', () => {
  it('keeps a short commit message', () => {
    expect(parseSandpiperConfig({ commitMessage: 'chore: short' }).commitMessage).toBe(
      'chore: short',
    )
  })
})

describe('mask edges', () => {
  it('drops a root path and truncates a long display string', () => {
    expect(maskUri('postgresql://db.example')).toBe('postgresql://db.example')
    expect(maskUri('postgresql://db.example/')).toBe('postgresql://db.example')
    expect(maskUri('postgresql://db.example:5432/')).toBe('postgresql://db.example:5432')
    const long = sanitizeDisplay('x'.repeat(300), 20)
    expect(long).toBe(`${'x'.repeat(20)}...`)
    expect(publicHost('   ')).toBe('(unparseable URI)')
  })

  it('ignores an unparseable pooler value', () => {
    expect(poolerWarning('not a uri')).toBeNull()
    expect(poolerWarning('http://[')).toBeNull()
  })
})

describe('migration edges', () => {
  it('reads an explicit directory, rejects an unknown tool, and drops unsafe names', () => {
    const config = parseSandpiperConfig({ migrationsDir: 'db/migrations' })
    expect(migrationsDirFor(config, null)).toBe('db/migrations')
    expect(migrationsDirFor(parseSandpiperConfig(undefined), null)).toBeNull()
    expect(() => defaultMigrationsDir('other' as 'payload')).toThrow(/Unexpected value: other/)
    expect(() =>
      idFromRepoPath('other' as 'payload', 'src/migrations', 'src/migrations/add.ts'),
    ).toThrow(/Unexpected value: other/)
    expect(safeMigrationName('http://db.example/app')).toBeNull()
    expect(safeMigrationName('owner@host')).toBeNull()
    expect(safeMigrationName('a..b')).toBeNull()
    expect(idFromRepoPath('payload', 'src/migrations', 'src/migrations/')).toBeNull()
    expect(idFromRepoPath('payload', 'src/migrations', 'src/migrations/../add.ts')).toBeNull()
    expect(
      idFromRepoPath('prisma', 'prisma/migrations', 'prisma/migrations/migration_lock.toml'),
    ).toBeNull()
    expect(
      idFromRepoPath('prisma', 'prisma/migrations', 'prisma/migrations/.hidden/x.sql'),
    ).toBeNull()
    expect(
      idFromRepoPath('supabase', 'supabase/migrations', 'supabase/migrations/init.sql'),
    ).toBeNull()
  })

  it('skips a broken prisma entry and a directory that cannot be read', async () => {
    const root = await tempDir()
    await writeProject(root, {
      'prisma/migrations/notes.txt': 'file\n',
      'prisma/migrations/a..b/migration.sql': 'select 1;\n',
    })
    await symlink('missing-target', join(root, 'prisma/migrations/broken'))
    const prisma = await listMigrationIds(root, 'prisma/migrations', 'prisma')
    expect([...prisma.keys()]).toEqual([])

    await writeFile(join(root, 'not-a-dir'), 'x\n')
    expect((await listMigrationIds(root, 'not-a-dir', 'payload')).size).toBe(0)

    const blocked = join(root, 'blocked')
    await mkdir(blocked)
    await chmod(blocked, 0o000)
    try {
      await expect(listMigrationIds(root, 'blocked', 'payload')).rejects.toThrow(
        /Could not read blocked/,
      )
    } finally {
      await chmod(blocked, 0o755)
    }
  })

  it('parses same-line names, short rows, separators, and non-numeric versions', () => {
    expect(
      parsePrismaStatus(
        'Following migrations have not yet been applied: !!!, 20240101120000_init\n20240202120000_next\na..b',
      )?.pending,
    ).toEqual(['20240101120000_init', '20240202120000_next'])
    expect(
      parsePrismaStatus('Following migrations have not yet been applied:\n\n20240101120000_init\n')
        ?.pending,
    ).toEqual(['20240101120000_init'])
    expect(
      parsePayloadStatus(
        ['│ Name │ Batch │ Ran │', '│ add_users │ 1 │', '│ a..b │ 1 │ No │'].join('\n'),
      ),
    ).toEqual([])
    const table = [
      '│ Local │ Remote │',
      '| --- | --- |',
      '│ add_users │  │',
      'local | remote',
    ].join('\n')
    expect(parseSupabaseStatus(table)?.pending).toEqual(['add_users'])
  })
})

describe('payload row shapes', () => {
  it('rejects a non-object payload and treats a missing row list as empty', async () => {
    const root = await tempDir()
    const argv = ['pnpm', 'exec', '--', 'payload', 'run']
    onSpawn(() => ({ status: 0, stdout: '@@sandpiper-rows@@[]\n' }))
    expect(await readMigrationRows({ cwd: root, argv, env: {} })).toEqual({
      ok: false,
      error: 'the query script returned an unexpected result',
    })
    onSpawn(() => ({ status: 0, stdout: '@@sandpiper-rows@@{"missingTable":true}\n' }))
    expect(await readMigrationRows({ cwd: root, argv, env: {} })).toEqual({
      ok: true,
      rows: [],
      missingTable: true,
    })
  })
})

describe('prompts', () => {
  it('prints the lead before asking for a phrase', async () => {
    setAnswers([typed('reviewed')])
    const captured = await capture(async () => {
      expect(await typeToContinue('reviewed', 'Read the SQL first.')).toBe(true)
    })
    expect(captured.text).toContain('Read the SQL first.')
  })
})

describe('sql review edges', () => {
  it('cancels an unreadable file and accepts an oversized file', async () => {
    const root = await tempDir()
    const relative = 'src/migrations/add_users.ts'
    const absolute = join(root, relative)
    setAnswers([typed('nope')])
    const missing = await capture(async () => {
      try {
        await reviewSqlFile(absolute, relative)
      } catch (error) {
        if (!(error instanceof FlowStop)) throw error
        console.log(error.message)
      }
    })
    expect(missing.text).toContain('Could not read')
    expect(missing.text).toContain('Left src/migrations/add_users.ts in place')

    await mkdir(join(root, 'src/migrations'), { recursive: true })
    await writeFile(absolute, Buffer.alloc(1_000_001, 0x61))
    setAnswers([typed('reviewed')])
    const huge = await capture(() => reviewSqlFile(absolute, relative))
    expect(huge.text).toContain('too large to print')
    expect(huge.text).not.toContain('Left ')
  })
})

describe('execute edges', () => {
  it('settles once when error and close both arrive', async () => {
    onSpawn(() => ({ errorEvent: new Error('late'), followWithClose: true }))
    const after = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm'], env: {} })).toBe(1)
    })
    expect(after.text).toContain('late')

    onSpawn(() => ({ errorEvent: new Error('early'), closeFirst: true }))
    const before = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm'], env: {} })).toBe(0)
    })
    expect(before.text).toContain('early')

    onSpawn(() => ({ errorEvent: new Error(`stream ${SECRET_URL}`), followWithClose: true }))
    const streamed = await streamCommand({
      cwd,
      argv: ['pnpm'],
      env: { DATABASE_URL: SECRET_URL },
      echo: false,
    })
    expect(streamed.status).toBe(1)
    expect(streamed.output).toContain('[redacted]')
    expect(streamed.output).not.toContain('user:secret')
  })

  it('redacts a non-Error throw, a null status, and a second truncated chunk', async () => {
    onSpawn(() => ({ spawnThrow: `string ${SECRET_URL}` }))
    const thrown = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm', SECRET_URL], env: {} })).toBe(1)
    })
    expect(thrown.text).toContain('[redacted]')
    expect(thrown.text).not.toContain(SECRET_URL)

    onSpawn(() => ({ spawnThrow: 'stream-string' }))
    const streamThrown = await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })
    expect(streamThrown).toMatchObject({ status: 1, output: 'stream-string', truncated: false })

    onSpawn(() => ({ spawnThrow: new Error('stream-error') }))
    const streamError = await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })
    expect(streamError.output).toContain('stream-error')

    onSpawn(() => ({ nullStatus: true }))
    const nulled = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm'], env: {} })).toBe(1)
    })
    expect(nulled.text).toContain('Command failed (exit 1).')

    onSpawn(() => ({ nullStatus: true }))
    expect((await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })).status).toBe(1)

    onSpawn(() => ({ signal: 'NOTREAL' as NodeJS.Signals }))
    const unknown = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm'], env: {} })).toBe(1)
    })
    expect(unknown.text).toContain('Command failed (exit 1).')

    onSpawn(() => ({ signal: 'SIGTERM' }))
    expect((await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })).status).toBe(143)

    onSpawn(() => ({
      status: 0,
      stdoutChunks: [Buffer.alloc(2 * 1024 * 1024 + 1, 0x61), Buffer.from('tail')],
    }))
    const truncated = await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })
    expect(truncated.truncated).toBe(true)
    expect(truncated.output).not.toContain('tail')
  })

  it('does not redact an untrusted value that is not a URI', async () => {
    onSpawn(() => ({ errorEvent: new Error('see longtokenvalue') }))
    const captured = await capture(async () => {
      await executeCommand({ cwd, argv: ['tool', '--token=longtokenvalue'], env: {} })
    })
    expect(captured.text).toContain('longtokenvalue')
  })

  it('keeps stderr quiet when echo is off and blocks Windows stream arguments', async () => {
    onSpawn(() => ({ status: 0, stderr: 'quiet-err' }))
    const quiet = await capture(async () => {
      await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })
    })
    expect(quiet.raw).not.toContain('quiet-err')

    const restore = setPlatform('win32')
    try {
      const blocked = await streamCommand({
        cwd,
        argv: ['supabase', `--remote=${SECRET_URL}\n`],
        env: { DATABASE_URL: `${SECRET_URL}\n` },
        echo: false,
      })
      expect(blocked.status).toBe(1)
      expect(blocked.output).toMatch(/cannot be passed safely on Windows/)
      expect(blocked.output).not.toContain('user:secret')

      onSpawn(() => ({ status: 0, stdout: 'ok' }))
      const plain = await streamCommand({ cwd, argv: ['pnpm', 'exec'], env: {}, echo: false })
      expect(plain.output).toBe('ok')

      onSpawn(() => ({ status: 0 }))
      await executeCommand({
        cwd,
        argv: ['pnpm', 'exec'],
        env: { DATABASE_URL: `${SECRET_URL}"` },
        announceSuccess: false,
      })

      onSpawn(() => ({ status: 0 }))
      await executeCommand({
        cwd,
        argv: ['pnpm', 'exec'],
        env: { DATABASE_URL: 1 as unknown as string },
        announceSuccess: false,
      })
    } finally {
      restore()
    }
  })
})

describe('github edges', () => {
  it('describes missing fields, unnamed checks, and gh results that are not strings', async () => {
    expect(prProblems({ number: 3 } satisfies PullRequest).join('\n')).toMatch(/unknown/)
    expect(prProblems({ number: 3, statusCheckRollup: null }).join('\n')).toMatch(
      /no status checks/,
    )
    const unnamed = prProblems({
      number: 3,
      state: 'MERGED',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }],
    })
    expect(unnamed.join('\n')).toMatch(/unnamed \(failure\)/)
    const pending = prProblems({
      number: 3,
      state: 'MERGED',
      statusCheckRollup: [{ name: 'ci', conclusion: '', state: '', status: '' }],
    })
    expect(pending.join('\n')).toMatch(/ci \(pending\)/)
    const blankConclusion = prProblems({
      number: 3,
      state: 'MERGED',
      statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: undefined }],
    })
    expect(blankConclusion.join('\n')).toMatch(/ci \(/)

    const root = await tempDir()
    onSync((call) => (call.file === 'gh' ? { status: null, stderr: '', stdout: '' } : undefined))
    expect(fetchPullRequest(root, 'feature').unavailable).toBe('gh pr view failed')

    onSync((call) =>
      call.file === 'gh' ? { status: 1, stderr: null, stdout: 'auth login required' } : undefined,
    )
    expect(fetchPullRequest(root, 'feature').unavailable).toMatch(/not signed in/)

    onSync((call) =>
      call.file === 'gh'
        ? { error: Object.assign(new Error('login required'), { code: 'EACCES' }) }
        : undefined,
    )
    expect(fetchPullRequest(root, 'feature').unavailable).toMatch(/not signed in/)

    onSync((call) =>
      call.file === 'gh'
        ? { error: { message: 'no pull request found', code: 'EOTHER' } }
        : undefined,
    )
    expect(fetchPullRequest(root, 'feature').unavailable).toMatch(
      /no pull request found for feature/,
    )

    onSync((call) => (call.file === 'gh' ? { error: 1 } : undefined))
    expect(fetchPullRequest(root, 'feature').unavailable).toMatch(/gh pr view failed/)

    onSync((call) => (call.file === 'gh' ? { status: 0, stdout: null } : undefined))
    expect(fetchPullRequest(root, 'feature').unavailable).toBe('gh pr view did not return JSON')
  })

  it('pastes the line when recording throws, and names a branchless comment failure', async () => {
    const { cwd: repo } = await makeGitProject({ staging: false })
    const logged = await capture(async () => {
      const log = console.log
      console.log = () => {
        console.log = log
        throw new Error('sink')
      }
      try {
        recordApply({
          cwd: repo,
          host: MASKED_URL,
          label: 'Staging',
          outcome: 'applied',
          names: [],
          knownPr: 4,
        })
      } finally {
        console.log = log
      }
    })
    expect(logged.text).toContain('Could not record the apply')

    const loose = await tempDir()
    onSync((call) =>
      call.file === 'gh' ? { status: null, stderr: 'no pull request found' } : undefined,
    )
    const branchless = await capture(async () => {
      recordApply({
        cwd: loose,
        host: MASKED_URL,
        label: 'Staging',
        outcome: 'failed',
        names: null,
        knownPr: 8,
      })
    })
    expect(branchless.text).toContain('this branch')
    expect(branchless.text).toContain('Could not comment on PR #8')

    onSync((call) => (call.file === 'gh' ? { status: 1, stderr: null, stdout: null } : undefined))
    const empty = await capture(async () => {
      recordApply({
        cwd: loose,
        host: MASKED_URL,
        label: 'Staging',
        outcome: 'failed',
        names: null,
        knownPr: 9,
      })
    })
    expect(empty.text).toContain('gh pr comment failed.')
    expect(
      applyLogLine({
        when: 't',
        label: 'L',
        host: MASKED_URL,
        outcome: 'applied',
        names: ['a'],
        user: 'u',
      }),
    ).toContain('a')
  })
})
