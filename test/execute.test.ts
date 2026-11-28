import { describe, expect, it } from 'vitest'

import { executeCommand, streamCommand } from '../src/execute.ts'
import { capture, SECRET_URL, setPlatform } from './support/harness.ts'
import { getSpawnCalls, onSpawn } from './support/state.ts'

const cwd = '/tmp'

describe('executeCommand', () => {
  it('refuses an empty argv and does not spawn', async () => {
    const captured = await capture(async () => {
      const code = await executeCommand({ cwd, argv: [], env: {} })
      expect(code).toBe(1)
    })
    expect(captured.text).toContain('No command to run.')
    expect(getSpawnCalls()).toHaveLength(0)
  })

  it('prints a redacted success line', async () => {
    onSpawn(() => ({ status: 0 }))
    const captured = await capture(async () => {
      const code = await executeCommand({
        cwd,
        argv: ['pnpm', 'exec', '--', 'prisma', 'migrate', 'status'],
        env: { DATABASE_URL: SECRET_URL },
        successLine: `done ${SECRET_URL}`,
      })
      expect(code).toBe(0)
    })
    expect(captured.text).toContain('done [redacted]')
    expect(captured.text).not.toContain(SECRET_URL)
  })

  it('prints nothing when announceSuccess is false', async () => {
    onSpawn(() => ({ status: 0 }))
    const captured = await capture(async () => {
      await executeCommand({
        cwd,
        argv: ['pnpm', 'exec'],
        env: {},
        successLine: 'Migrations completed.',
        announceSuccess: false,
      })
    })
    expect(captured.text).not.toContain('Migrations completed.')
  })

  it('reports a non-zero exit and a signal as 128 plus the signal number', async () => {
    onSpawn(() => ({ status: 3 }))
    const failed = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm'], env: {} })).toBe(3)
    })
    expect(failed.text).toContain('Command failed (exit 3).')

    onSpawn(() => ({ signal: 'SIGTERM' }))
    const signaled = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm'], env: {} })).toBe(143)
    })
    expect(signaled.text).toContain('Command failed (exit 143).')
  })

  it('redacts a spawn throw and an error event', async () => {
    onSpawn(() => ({ spawnThrow: new Error(`boom ${SECRET_URL}`) }))
    const thrown = await capture(async () => {
      expect(
        await executeCommand({
          cwd,
          argv: [`--remote=${SECRET_URL}`],
          env: { DATABASE_URL: SECRET_URL },
        }),
      ).toBe(1)
    })
    expect(thrown.text).toContain('[redacted]')
    expect(thrown.text).not.toContain('user:secret')

    onSpawn(() => ({ errorEvent: new Error(`event ${SECRET_URL}`) }))
    const event = await capture(async () => {
      expect(await executeCommand({ cwd, argv: ['pnpm'], env: { POSTGRES_URL: SECRET_URL } })).toBe(
        1,
      )
    })
    expect(event.text).toContain('[redacted]')
    expect(event.text).not.toContain(SECRET_URL)
  })

  it('passes a safe URL as one argv element with shell false on Unix', async () => {
    onSpawn(() => ({ status: 0 }))
    await executeCommand({
      cwd,
      argv: ['pnpm', 'exec', '--', 'drizzle-kit', 'migrate', '--url', SECRET_URL],
      env: { DATABASE_URL: SECRET_URL },
      announceSuccess: false,
    })
    const call = getSpawnCalls()[0]
    expect(call?.options.shell).toBe(false)
    expect(call?.args).toContain(SECRET_URL)
  })
})

describe('windows spawn guard', () => {
  it('refuses a URL or argument with a cmd breakout and does not spawn', async () => {
    const restore = setPlatform('win32')
    try {
      for (const url of [
        `${SECRET_URL}"`,
        `${SECRET_URL}\n`,
        `${SECRET_URL}\r`,
        `${SECRET_URL}\u0000`,
      ]) {
        const captured = await capture(async () => {
          expect(
            await executeCommand({
              cwd,
              argv: ['pnpm', 'exec', '--', 'prisma', '--db', url],
              env: { DATABASE_URL: url },
            }),
          ).toBe(1)
        })
        expect(captured.text).toMatch(/cannot be passed safely on Windows/)
        expect(getSpawnCalls()).toHaveLength(0)
      }
      const captured = await capture(async () => {
        expect(
          await executeCommand({
            cwd,
            argv: ['pnpm', 'safe\narg'],
            env: { DATABASE_URL: SECRET_URL },
          }),
        ).toBe(1)
      })
      expect(captured.text).toContain('Command arguments contain characters')
      expect(getSpawnCalls()).toHaveLength(0)
    } finally {
      restore()
    }
  })

  it('drops a cached varlock graph before the child starts', async () => {
    onSpawn(() => ({ status: 0 }))
    await executeCommand({
      cwd,
      argv: ['pnpm', 'run', '--silent', 'db:migrate'],
      env: { ['__VARLOCK_ENV']: '{"config":{}}', DATABASE_URL: SECRET_URL },
      announceSuccess: false,
    })
    expect(getSpawnCalls()[0]?.env['__VARLOCK_ENV']).toBeUndefined()
    expect(getSpawnCalls()[0]?.env.DATABASE_URL).toBe(SECRET_URL)
  })

  it('passes a safe URL as %DATABASE_URL% inside the quoted command line', async () => {
    const restore = setPlatform('win32')
    try {
      onSpawn(() => ({ status: 0 }))
      await executeCommand({
        cwd,
        argv: ['pnpm', 'exec', '--', 'drizzle-kit', 'migrate', '--url', SECRET_URL],
        env: { DATABASE_URL: SECRET_URL },
        announceSuccess: false,
      })
      await streamCommand({
        cwd,
        argv: ['supabase', 'db', 'push', `--remote=${SECRET_URL}`, '--yes'],
        env: { DATABASE_URL: SECRET_URL },
        echo: false,
      })
      const commands = getSpawnCalls().map((call) => call.file)
      expect(commands[0]).toContain('"%DATABASE_URL%"')
      expect(commands[0]).not.toContain('user:secret')
      expect(commands[1]).toContain('"--remote=%DATABASE_URL%"')
      expect(commands[1]).not.toContain(SECRET_URL)
      expect(getSpawnCalls()[0]?.options.shell).toBe(true)
    } finally {
      restore()
    }
  })
})

describe('streamCommand', () => {
  it('returns the empty-argv failure without spawning', async () => {
    const result = await streamCommand({ cwd, argv: [], env: {} })
    expect(result).toEqual({ status: 1, output: 'No command to run.', truncated: false })
    expect(getSpawnCalls()).toHaveLength(0)
  })

  it('marks stdout over 2 MiB as truncated and keeps the earlier bytes', async () => {
    onSpawn(() => ({ status: 0, stdout: 'kept', stdoutBytes: 2 * 1024 * 1024 + 1 }))
    const result = await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })
    expect(result.truncated).toBe(true)
    expect(result.status).toBe(0)
  })

  it('reports a missing pipe and redacts an error event', async () => {
    onSpawn(() => ({ missingPipes: true }))
    const missing = await streamCommand({ cwd, argv: ['pnpm'], env: {} })
    expect(missing.output).toBe('Could not read the command output.')

    onSpawn(() => ({ errorEvent: new Error(`nope ${SECRET_URL}`) }))
    const failed = await streamCommand({
      cwd,
      argv: ['tool', SECRET_URL],
      env: { DATABASE_URL_STAGING: SECRET_URL },
      echo: false,
    })
    expect(failed.status).toBe(1)
    expect(failed.output).toContain('[redacted]')
    expect(failed.output).not.toContain('user:secret')
  })

  it('echoes the child stdout only when echo is left on', async () => {
    onSpawn(() => ({ status: 0, stdout: 'child-out', stderr: 'child-err' }))
    const echoed = await capture(async () => {
      const result = await streamCommand({ cwd, argv: ['pnpm'], env: {} })
      expect(result.output).toBe('child-out')
    })
    expect(echoed.raw).toContain('child-out')
    expect(echoed.raw).toContain('child-err')

    onSpawn(() => ({ status: 0, stdout: 'quiet-out' }))
    const quiet = await capture(async () => {
      await streamCommand({ cwd, argv: ['pnpm'], env: {}, echo: false })
    })
    expect(quiet.raw).not.toContain('quiet-out')
  })
})

describe('secret collection', () => {
  it('redacts trusted keys, :// values, and argv that contains ://', async () => {
    onSpawn(() => ({
      errorEvent: new Error(`see ${SECRET_URL} and postgres://other:secret@db.example/app`),
    }))
    const captured = await capture(async () => {
      await executeCommand({
        cwd,
        argv: ['tool', 'postgres://other:secret@db.example/app'],
        env: {
          DATABASE_URL: SECRET_URL,
          DATABASE_URI: 'postgres://db.example/uri-secret',
          DATABASE_URL_PRODUCTION_UNPOOLED: 'short',
          EXTRA: 'postgres://extra:secret@db.example/extra',
        },
      })
    })
    expect(captured.text).not.toContain('user:secret')
    expect(captured.text).not.toContain('other:secret')
    expect(captured.text).not.toContain('extra:secret')
    expect(captured.text).toContain('[redacted]')
  })
})
