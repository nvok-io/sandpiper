import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseSandpiperConfig } from '../src/config.ts'
import { FlowStop } from '../src/errors.ts'
import { parsePayloadStatus, parseSupabaseStatus } from '../src/migrations.ts'
import { loadProject } from '../src/project.ts'
import { applyMigrations } from '../src/remote.ts'
import { discoverTargets, parseSchema, readSchemaFile, resolveTarget } from '../src/schema.ts'
import { capture, SECRET_URL, setTty, tempDir, typed, writeProject } from './support/harness.ts'
import { setAnswers } from './support/state.ts'

import type { Target } from '../src/schema.ts'

const config = parseSandpiperConfig(undefined)

function envTarget(overrides: Partial<Target> = {}): Target {
  return {
    label: 'Staging',
    key: 'DATABASE_URL_STAGING',
    token: 'STAGING',
    value: { kind: 'envfile' },
    sensitive: true,
    requiresMerge: false,
    bare: false,
    extras: [],
    ...overrides,
  }
}

describe('parsers that ignore a bad row', () => {
  it('skips a payload line before the header and a short supabase row', () => {
    expect(
      parsePayloadStatus(
        ['│ nope │', '│ Name │ Batch │ Ran │', '│ add_users │ 1 │ No │'].join('\n'),
      ),
    ).toEqual([{ name: 'add_users', batch: 1, ran: false }])

    const swapped = parseSupabaseStatus(
      ['│ nope │', '│ Remote │ Local │', '│ 20240101120000 │', '│  │ only │'].join('\n'),
    )
    expect(swapped?.pending).toEqual(['only'])
    expect(swapped?.unknown).toEqual(['20240101120000'])
    expect(parseSupabaseStatus(['│ Local │ Remote │', '│ only │'].join('\n'))?.pending).toEqual([
      'only',
    ])
  })

  it('ignores a schema line that is not an assignment and reads an extra from the environment', () => {
    const text = `not a key\nDATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}\n`
    expect(parseSchema(text).items.has('DATABASE_URL_STAGING_UNPOOLED')).toBe(true)
    const found = discoverTargets({
      config: parseSandpiperConfig({ extraEnvVars: ['SHADOW_URL'] }),
      schemaText: text,
      env: { SHADOW_URL_STAGING: SECRET_URL },
    })
    expect(found.targets[0]?.extras[0]?.value).toEqual({ kind: 'literal', value: SECRET_URL })
  })
})

describe('apply when no tool and no script remain', () => {
  it('does not warn about a script Sandpiper could not attribute', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, {
      'package.json': `${JSON.stringify({ name: 'fixture', packageManager: 'pnpm@12.23.0' })}\n`,
      '.env.schema': `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}\n`,
    })
    const project = await loadProject(cwd)
    const target = discoverTargets({
      config: project.config,
      schemaText: await readSchemaFile(cwd, '.env.schema'),
      env: {},
    }).targets[0]
    if (!target) throw new Error('missing target')
    const restore = setTty({ stdin: true, stdout: true })
    setAnswers([typed('nope')])
    try {
      const captured = await capture(async () => {
        await expect(applyMigrations({ project, tool: null, target })).rejects.toBeInstanceOf(
          FlowStop,
        )
      })
      expect(captured.text).not.toContain('user:secret')
      expect(captured.text).toContain('Resolving DATABASE_URL_STAGING_UNPOOLED only.')
    } finally {
      restore()
    }
  })
})

describe('env files that are blank, quoted empty, or not inside a directory', () => {
  it('rejects a blank key, an empty quote, a project-root schema, and a hidden current env name', async () => {
    const blank = await tempDir()
    await writeProject(blank, { '.env.schema': 'DATABASE_URL_STAGING=\n' })
    const blankText = await readSchemaFile(blank, '.env.schema')
    const blankTarget = discoverTargets({ config, schemaText: blankText, env: {} }).targets[0]
    if (!blankTarget) throw new Error('missing target')
    await expect(resolveTarget(blankTarget, '.env.schema', blank)).rejects.toThrow(/is blank/)

    const quoted = await tempDir()
    await writeProject(quoted, {
      '.env.schema': 'DATABASE_URL_STAGING=\n',
      '.env': `DATABASE_URL_STAGING="\nDATABASE_URL_STAGING=""\nDATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    const quotedText = await readSchemaFile(quoted, '.env.schema')
    const quotedTarget = discoverTargets({ config, schemaText: quotedText, env: {} }).targets[0]
    if (!quotedTarget) throw new Error('missing target')
    expect((await resolveTarget(quotedTarget, '.env.schema', quoted)).url).toBe(SECRET_URL)

    await expect(resolveTarget(envTarget(), '.', blank)).rejects.toThrow(
      /must stay inside the project/,
    )

    const named = await tempDir()
    await writeProject(named, {
      '.env.schema': '# @currentEnv=_hidden\n# @currentEnv=preview\nDATABASE_URL_STAGING=\n',
      '.env.preview': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    const namedText = await readSchemaFile(named, '.env.schema')
    const namedTarget = discoverTargets({ config, schemaText: namedText, env: {} }).targets[0]
    if (!namedTarget) throw new Error('missing target')
    expect((await resolveTarget(namedTarget, '.env.schema', named)).url).toBe(SECRET_URL)
  })

  it('rejects a schema that is a directory, a symlink outside the project, huge, or unreadable', async () => {
    const directory = await tempDir()
    await mkdir(join(directory, '.env.schema'))
    await expect(resolveTarget(envTarget(), '.env.schema', directory)).rejects.toThrow(
      /is not a file/,
    )

    const outside = await tempDir()
    const linked = await tempDir()
    await writeFile(join(outside, 'schema'), 'DATABASE_URL_STAGING=\n')
    await symlink(join(outside, 'schema'), join(linked, '.env.schema'))
    await expect(resolveTarget(envTarget(), '.env.schema', linked)).rejects.toThrow(
      /must stay inside the project/,
    )

    const huge = await tempDir()
    await writeFile(join(huge, '.env.schema'), Buffer.alloc(1_000_001, 0x61))
    await expect(resolveTarget(envTarget(), '.env.schema', huge)).rejects.toThrow(/too large/)

    const hidden = await tempDir()
    const nested = join(hidden, 'nested')
    await mkdir(nested)
    await writeFile(join(nested, '.env.schema'), '# @currentEnv=preview\nDATABASE_URL_STAGING=\n')
    await chmod(nested, 0o000)
    try {
      await expect(resolveTarget(envTarget(), 'nested/.env.schema', hidden)).rejects.toThrow(
        /Could not read the schema file/,
      )
    } finally {
      await chmod(nested, 0o755)
    }
  })
})
