import { describe, expect, it } from 'vitest'

import { BOTH_SCHEMA, STAGING_SCHEMA } from './support/fixtures.ts'
import {
  askedMessages,
  expectExit,
  makeProject,
  MASKED_URL,
  no,
  OP_REF as OP,
  pick,
  runIn,
  typed,
  SECRET_URL,
  yes,
} from './support/harness.ts'
import { getAsked } from './support/state.ts'

import type { ProjectOptions } from './support/harness.ts'

function payload(options: ProjectOptions = {}): ProjectOptions {
  return {
    dependencies: { payload: '1.0.0', ...options.dependencies },
    installed: { payload: null, ...options.installed },
    files: options.files ?? { '.env.schema': STAGING_SCHEMA },
    scripts: options.scripts,
    sandpiper: options.sandpiper,
    packageManager: options.packageManager,
  }
}

describe('run gates', () => {
  it('prints the npm fallback warning and stays quiet when a package manager is declared', async () => {
    const warned = await runIn(
      await makeProject({ packageManager: null, scripts: { migrate: 'echo migrate' } }),
      { tty: false },
    )
    expect(warned.text).toContain('No packageManager field or lockfile found. Using npm.')
    expect(warned.text).toContain('Run sandpiper in a terminal.')

    const quiet = await runIn(await makeProject({ scripts: { migrate: 'echo migrate' } }), {
      tty: false,
    })
    expect(quiet.text).not.toContain('Using npm.')
    expect(quiet.text).toContain('Run sandpiper in a terminal.')
  })

  it('refuses a project with no script and no tool before the TTY check', async () => {
    const result = await runIn(await makeProject(), { tty: false })
    expect(result.text).toContain(
      'No db:migrate or migrate script found, and no supported tool (Prisma, Drizzle, Payload, or Supabase) was detected.',
    )
    expect(result.text).not.toContain('Run sandpiper in a terminal.')
    expectExit(result, 1)
  })

  it.each([
    { stdin: false, stdout: true },
    { stdin: true, stdout: false },
    { stdin: false, stdout: false },
  ])('requires a TTY on stdin and stdout %j', async (tty) => {
    const result = await runIn(await makeProject({ scripts: { migrate: 'echo migrate' } }), { tty })
    expect(result.text).toContain('Run sandpiper in a terminal.')
    expectExit(result, 1)
  })
})

describe('menus', () => {
  it('always lists Generate and defaults to Status', async () => {
    const result = await runIn(await makeProject({ scripts: { migrate: 'echo migrate' } }), {
      answers: [pick('generate')],
    })
    const action = getAsked()[0]
    expect(action?.message).toBe('What do you want to do?')
    expect(action?.default).toBe('status')
    expect(action?.choices?.map((choice) => choice.name)).toEqual(['Status', 'Migrate', 'Generate'])
    expect(result.text).toContain('Generate is only available for Payload.')
    expect(askedMessages()).not.toContain('Which database?')
    expectExit(result, 1)
  })

  it('does not ask for a tool when a script exists, even if several tools are installed', async () => {
    const result = await runIn(
      await makeProject(
        payload({
          scripts: { 'db:migrate': 'echo db', migrate: 'echo migrate' },
          dependencies: { prisma: '1.0.0', payload: '1.0.0' },
          installed: { prisma: '{"name":"prisma","version":"7.1.0"}\n', payload: null },
        }),
      ),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    expect(askedMessages()).not.toContain(
      'More than one tool was found. Which should Sandpiper run?',
    )
    expect(result.text).toContain('Status completed.')
  })

  it('warns and uses the only detected tool when there is no script', async () => {
    const result = await runIn(await makeProject(payload()), {
      answers: [pick('status'), pick('0')],
      spawn: () => ({ status: 0, stdout: '' }),
    })
    expect(result.text).toContain(
      'No db:migrate or migrate script found. Using the default Payload command.',
    )
    expect(askedMessages()).not.toContain(
      'More than one tool was found. Which should Sandpiper run?',
    )
  })

  it('asks only for the tools that were detected', async () => {
    const result = await runIn(
      await makeProject({
        dependencies: { prisma: '1.0.0', 'drizzle-kit': '1.0.0' },
        installed: {
          prisma: '{"name":"prisma","version":"7.1.0"}\n',
          'drizzle-kit': null,
        },
        files: { '.env.schema': STAGING_SCHEMA },
      }),
      {
        answers: [pick('status'), pick('drizzle'), pick('0')],
        spawn: () => ({ status: 0, stdout: '' }),
      },
    )
    const tool = getAsked()[1]
    expect(tool?.message).toBe('More than one tool was found. Which should Sandpiper run?')
    expect(tool?.choices?.map((choice) => choice.name)).toEqual(['Prisma', 'Drizzle'])
    expect(result.text).toContain('Using the default Drizzle command.')
  })
})

describe('shell export, D1, and targets', () => {
  it('warns about a shell DATABASE_URL, leaves it set, and masks the host', async () => {
    let stillSet = false
    const result = await runIn(await makeProject(payload()), {
      env: { DATABASE_URL: SECRET_URL },
      answers: [
        pick('status'),
        typed('0', () => {
          stillSet = process.env.DATABASE_URL === SECRET_URL
        }),
      ],
      spawn: () => ({ status: 0, stdout: '' }),
    })
    expect(stillSet).toBe(true)
    expect(result.text).not.toContain(MASKED_URL)
    expect(result.text).not.toContain('user:secret')
    expect(result.text).toContain('DATABASE_URL is set in this shell.')
    expect(result.text).toContain('Unset it unless you mean to develop against it.')
  })

  it('prints an op:// shell value without parsing it as a URI', async () => {
    const result = await runIn(await makeProject(payload()), {
      env: { DATABASE_URL: OP },
      answers: [pick('status'), pick('0')],
      spawn: () => ({ status: 0, stdout: '' }),
    })
    expect(result.text).toContain(OP)
    expect(result.text).not.toContain('(unparseable URI)')
  })

  it('asks before continuing with only the D1 adapter and cancels on No', async () => {
    const cancelled = await runIn(
      await makeProject(
        payload({ dependencies: { payload: '1.0.0', '@payloadcms/db-d1-sqlite': '1.0.0' } }),
      ),
      { answers: [pick('status'), no] },
    )
    expect(cancelled.text).toContain('Cloudflare D1 is reached through a Worker binding')
    expect(getAsked().at(-1)?.message).toBe('Continue anyway?')
    expect(getAsked().at(-1)?.default).toBe(false)
    expect(cancelled.text).toContain('Cancelled.')
    expectExit(cancelled, 0)

    const continued = await runIn(
      await makeProject(
        payload({ dependencies: { payload: '1.0.0', '@payloadcms/db-d1-sqlite': '1.0.0' } }),
      ),
      { answers: [pick('status'), yes, pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    expect(continued.text).toContain('Status completed.')
  })

  it('does not ask about D1 when another adapter is installed', async () => {
    await runIn(
      await makeProject(
        payload({
          dependencies: {
            payload: '1.0.0',
            '@payloadcms/db-d1-sqlite': '1.0.0',
            '@payloadcms/db-postgres': '1.0.0',
          },
        }),
      ),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    expect(askedMessages()).not.toContain('Continue anyway?')
  })

  it('halts with the default, custom, and explicit missing-target sentences', async () => {
    const defaults = await runIn(await makeProject(payload({ files: {} })), {
      answers: [pick('status')],
    })
    expect(defaults.text).toContain('No staging or production database URL is set.')
    expectExit(defaults, 1)

    const custom = await runIn(
      await makeProject(
        payload({ sandpiper: { dbEnvVar: 'DB_URL', schemaFile: 'env/schema.txt' }, files: {} }),
      ),
      { answers: [pick('status')] },
    )
    expect(custom.text).toContain('DB_URL_<TARGET>_UNPOOLED')

    const named = await runIn(
      await makeProject(payload({ sandpiper: { targets: { Staging: 'MISSING_URL' } }, files: {} })),
      { answers: [pick('status')] },
    )
    expect(named.text).toContain('None of the "sandpiper.targets" variables')
    expect(named.text).toContain('MISSING_URL (named in package.json but not usable)')
  })

  it('prints a schema warning before halting when nothing is usable', async () => {
    const result = await runIn(
      await makeProject(
        payload({ files: { '.env.schema': 'DATABASE_URL_STAGING_UNPOOLED=fn(nope)\n' } }),
      ),
      { answers: [pick('status')] },
    )
    expect(result.text).toMatch(/varlock expression/)
    expect(result.text).toContain('No staging or production database URL is set.')
  })
})

describe('target menu and dispatch', () => {
  it('shows one target and the masked, op, or env-file secret', async () => {
    const literal = await runIn(await makeProject(payload()), {
      answers: [pick('status'), pick('0')],
      spawn: () => ({ status: 0, stdout: '' }),
    })
    const row = getAsked().find((prompt) => prompt.message === 'Which database?')
    expect(row?.choices?.[0]?.name).toContain('Staging')
    expect(row?.choices?.[0]?.name).toContain('DATABASE_URL_STAGING_UNPOOLED')
    expect(row?.choices?.[0]?.name).toContain('(set)')
    expect(row?.choices?.[0]?.name).not.toContain(MASKED_URL)
    expect(literal.text).toContain('That was Staging.')
    expect(literal.text).not.toContain(MASKED_URL)

    const reference = await runIn(
      await makeProject(
        payload({ files: { '.env.schema': `DATABASE_URL_STAGING_UNPOOLED=${OP}\n` } }),
      ),
      {
        answers: [pick('status'), pick('0')],
        spawn: () => ({ status: 0, stdout: '' }),
        sync: (call) => (call.file === 'op' ? { status: 0, stdout: `${SECRET_URL}\n` } : undefined),
      },
    )
    expect(getAsked().at(-1)?.choices?.[0]?.name).toContain(OP)
    expect(reference.text).not.toContain(MASKED_URL)
    expect(reference.text).not.toContain(SECRET_URL)
    expect(reference.text).toContain('That was Staging.')

    const blank = await runIn(
      await makeProject(
        payload({
          files: {
            '.env.schema': 'DATABASE_URL_STAGING=\n',
            '.env': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
          },
        }),
      ),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    expect(getAsked().at(-1)?.choices?.[0]?.name).toContain('(env file)')
    expect(blank.text).toContain('Status completed.')
  })

  it('warns only when a schema item is explicitly not sensitive', async () => {
    const unmarked = await runIn(
      await makeProject(
        payload({ files: { '.env.schema': `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}\n` } }),
      ),
      { answers: [pick('status'), pick('0')], spawn: () => ({ status: 0, stdout: '' }) },
    )
    expect(unmarked.text).toContain('not marked @sensitive')

    const marked = await runIn(await makeProject(payload()), {
      answers: [pick('status'), pick('0')],
      spawn: () => ({ status: 0, stdout: '' }),
    })
    expect(marked.text).not.toContain('not marked @sensitive')

    const envOnly = await runIn(await makeProject(payload({ files: {} })), {
      env: { DATABASE_URL_STAGING_UNPOOLED: SECRET_URL },
      answers: [pick('status'), pick('0')],
      spawn: () => ({ status: 0, stdout: '' }),
    })
    expect(envOnly.text).not.toContain('not marked @sensitive')
  })

  it('dispatches status, and lists both targets with staging first', async () => {
    const result = await runIn(
      await makeProject(payload({ files: { '.env.schema': BOTH_SCHEMA } })),
      {
        answers: [pick('status'), pick('0')],
        spawn: () => ({ status: 0, stdout: '' }),
      },
    )
    const choices = getAsked().find((prompt) => prompt.message === 'Which database?')?.choices ?? []
    expect(choices.map((choice) => choice.name?.split('  ')[0])).toEqual(['Staging', 'Production'])
    expect(result.text).toContain('Status completed.')
    expect(result.text).not.toContain('Apply migrations to production?')
    expectExit(result, 0)
  })
})
