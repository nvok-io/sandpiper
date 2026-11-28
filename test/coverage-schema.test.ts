import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseSandpiperConfig } from '../src/config.ts'
import { EnvError } from '../src/errors.ts'
import { discoverTargets, readSchemaFile, resolveTarget, shownSecret } from '../src/schema.ts'
import { OP_REF, SECRET_URL, tempDir, writeProject } from './support/harness.ts'
import { onSync } from './support/state.ts'

import type { SandpiperConfig } from '../src/config.ts'
import type { Target } from '../src/schema.ts'

const config = parseSandpiperConfig(undefined)

function target(overrides: Partial<Target> = {}): Target {
  return {
    label: 'Staging',
    key: 'DATABASE_URL_STAGING',
    token: 'STAGING',
    value: { kind: 'literal', value: SECRET_URL },
    sensitive: true,
    requiresMerge: false,
    bare: false,
    extras: [],
    ...overrides,
  }
}

async function withProcess(env: Record<string, string | undefined>, fn: () => Promise<void>) {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await fn()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('schema discovery edges', () => {
  it('skips an explicit value that is not a URI and ranks equal tokens', () => {
    const explicit = parseSandpiperConfig({
      targets: { Staging: 'DATABASE_URL_STAGING', '---': 'DATABASE_URL' },
      extraEnvVars: ['SHADOW_URL'],
    })
    const skipped = discoverTargets({
      config: explicit,
      schemaText: null,
      env: { DATABASE_URL_STAGING: 'nope', DATABASE_URL: SECRET_URL },
    })
    expect(skipped.targets.map((item) => item.label)).toEqual(['---'])
    expect(skipped.warnings.join('\n')).toMatch(/not a URI or an op:\/\/ reference/)
    expect(skipped.targets[0]?.extras).toEqual([])

    const ranked = discoverTargets({
      config,
      schemaText: [
        'DATABASE_URL_QA=postgresql://db.example/qa',
        'DATABASE_URL_DEV=postgresql://db.example/dev',
        'DATABASE_URL_PRODUCTION=postgresql://db.example/prod',
        'DATABASE_URL_STAGING=postgresql://db.example/stage',
      ].join('\n'),
      env: {},
    })
    expect(ranked.targets.map((item) => item.token)).toEqual(['STAGING', 'PRODUCTION', 'DEV', 'QA'])

    const bareOnly = discoverTargets({
      config,
      schemaText: 'DATABASE_URL_QA=not-a-uri\n',
      env: {},
    })
    expect(bareOnly.targets).toEqual([])
    expect(bareOnly.warnings.join('\n')).toMatch(/DATABASE_URL_QA is not a URI/)

    const sensitive = discoverTargets({
      config,
      schemaText:
        '# @defaultSensitive=true\n# @sensitive=false\nDATABASE_URL_STAGING_UNPOOLED=postgresql://db.example/app\n',
      env: {},
    })
    expect(sensitive.targets[0]?.sensitive).toBe(false)

    const fromNumber = discoverTargets({
      config,
      schemaText: `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}\n`,
      env: { DATABASE_URL_STAGING_UNPOOLED: 1 as unknown as string },
    })
    expect(fromNumber.targets[0]?.value).toEqual({ kind: 'literal', value: SECRET_URL })
  })

  it('resolves @currentEnv from the schema, the env files, or a present but unusable process value', async () => {
    await withProcess({ APP_ENV: undefined, VARLOCK_ENV: undefined }, async () => {
      const fromSchema = await tempDir()
      await writeProject(fromSchema, {
        '.env.schema': '# @currentEnv=$APP_ENV\nAPP_ENV=preview\nDATABASE_URL_STAGING=\n',
        '.env.preview': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
      })
      const schemaText = await readSchemaFile(fromSchema, '.env.schema')
      const found = discoverTargets({ config, schemaText, env: {} })
      const picked = found.targets[0]
      if (!picked) throw new Error('missing target')
      expect((await resolveTarget(picked, '.env.schema', fromSchema)).url).toBe(SECRET_URL)

      const fromFile = await tempDir()
      await writeProject(fromFile, {
        '.env.schema': '# @currentEnv=$APP_ENV\nDATABASE_URL_STAGING=\n',
        '.env.local': 'APP_ENV=preview\n',
        '.env.preview': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
      })
      const fileText = await readSchemaFile(fromFile, '.env.schema')
      const fileTarget = discoverTargets({ config, schemaText: fileText, env: {} }).targets[0]
      if (!fileTarget) throw new Error('missing target')
      expect((await resolveTarget(fileTarget, '.env.schema', fromFile)).url).toBe(SECRET_URL)

      const invalid = await tempDir()
      await writeProject(invalid, {
        '.env.schema': '# @currentEnv=$APP_ENV\nAPP_ENV=not a name\nDATABASE_URL_STAGING=\n',
        '.env': 'APP_ENV=!!!\n',
        '.env.local': 'APP_ENV=preview\n',
        '.env.preview': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
      })
      const invalidText = await readSchemaFile(invalid, '.env.schema')
      const invalidTarget = discoverTargets({ config, schemaText: invalidText, env: {} }).targets[0]
      if (!invalidTarget) throw new Error('missing target')
      expect((await resolveTarget(invalidTarget, '.env.schema', invalid)).url).toBe(SECRET_URL)
    })

    await withProcess({ APP_ENV: 'not a name' }, async () => {
      const cwd = await tempDir()
      await writeProject(cwd, {
        '.env.schema': '# @currentEnv=$APP_ENV\nDATABASE_URL_STAGING=\n',
        '.env': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
      })
      const schemaText = await readSchemaFile(cwd, '.env.schema')
      const picked = discoverTargets({ config, schemaText, env: {} }).targets[0]
      if (!picked) throw new Error('missing target')
      expect((await resolveTarget(picked, '.env.schema', cwd)).url).toBe(SECRET_URL)
    })
  })
})

describe('env file edges', () => {
  it('reads quoted, exported, commented, and ignored lines', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, {
      '.env.schema': '# @currentEnv=preview\nDATABASE_URL_STAGING=\n',
      '.env': [
        '# comment',
        '',
        'export DATABASE_URL_STAGING = postgresql://db.example/export',
        'DATABASE_URL_STAGINGX=postgresql://db.example/longer',
        'DATABASE_URL_STAGING value',
        'DATABASE_URL_STAGING="quoted"',
        "DATABASE_URL_STAGING='single'",
        'DATABASE_URL_STAGING="unclosed',
        'DATABASE_URL_STAGING=',
        'DATABASE_URL_STAGING=""',
        'DATABASE_URL_STAGING=   # comment',
        `DATABASE_URL_STAGING=${SECRET_URL} # kept`,
      ].join('\n'),
      '.env.preview': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    const schemaText = await readSchemaFile(cwd, '.env.schema')
    const picked = discoverTargets({ config, schemaText, env: {} }).targets[0]
    if (!picked) throw new Error('missing target')
    expect(shownSecret(picked.value)).toBe('(env file)')
    expect((await resolveTarget(picked, '.env.schema', cwd)).url).toBe(SECRET_URL)
  })

  it('rejects a NUL, resolves an op reference, and refuses unusable files', async () => {
    const nulled = await tempDir()
    await writeProject(nulled, {
      '.env.schema': 'DATABASE_URL_STAGING=\n',
      '.env': `DATABASE_URL_STAGING=postgresql://db.example/app\u0000\n`,
    })
    const nulledText = await readSchemaFile(nulled, '.env.schema')
    const nulledTarget = discoverTargets({ config, schemaText: nulledText, env: {} }).targets[0]
    if (!nulledTarget) throw new Error('missing target')
    await expect(resolveTarget(nulledTarget, '.env.schema', nulled)).rejects.toThrow(
      /not a URI or an op:\/\/ reference/,
    )

    const op = await tempDir()
    await writeProject(op, {
      '.env.schema': 'DATABASE_URL_STAGING=\n',
      '.env': `DATABASE_URL_STAGING=${OP_REF}\n`,
    })
    onSync((call) => (call.file === 'op' ? { status: 0, stdout: `${SECRET_URL}\n` } : undefined))
    const opText = await readSchemaFile(op, '.env.schema')
    const opTarget = discoverTargets({ config, schemaText: opText, env: {} }).targets[0]
    if (!opTarget) throw new Error('missing target')
    expect((await resolveTarget(opTarget, '.env.schema', op)).url).toBe(SECRET_URL)

    onSync((call) =>
      call.file === 'op'
        ? { error: Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }) }
        : undefined,
    )
    await expect(resolveTarget(opTarget, '.env.schema', op)).rejects.toThrow(/1Password CLI/)

    onSync((call) => (call.file === 'op' ? { status: null, stderr: '', stdout: '' } : undefined))
    await expect(resolveTarget(opTarget, '.env.schema', op)).rejects.toThrow(/op read/)

    onSync((call) => (call.file === 'op' ? { status: 1, stderr: null, stdout: '' } : undefined))
    await expect(resolveTarget(opTarget, '.env.schema', op)).rejects.toThrow(/`op read`\)\./)

    onSync((call) => (call.file === 'op' ? { status: 0, stdout: null } : undefined))
    await expect(resolveTarget(opTarget, '.env.schema', op)).rejects.toThrow(/was empty/)

    await expect(
      resolveTarget(target({ value: { kind: 'op', ref: 'op://not valid' } }), '.env.schema', op),
    ).rejects.toThrow(/not usable/)

    await expect(
      resolveTarget(target({ value: { kind: 'envfile' }, key: 'bad-name' }), '.env.schema', op),
    ).rejects.toThrow(/not usable/)

    await expect(
      resolveTarget(target({ value: { kind: 'envfile' } }), '../outside', op),
    ).rejects.toThrow(/inside the project/)
  })

  it('rejects a loop, an outside symlink, a directory, a huge file, and an unreadable file', async () => {
    const loop = await tempDir()
    await writeProject(loop, { '.env.schema': 'DATABASE_URL_STAGING=\n' })
    await symlink('.env', join(loop, '.env'))
    const loopText = await readSchemaFile(loop, '.env.schema')
    const loopTarget = discoverTargets({ config, schemaText: loopText, env: {} }).targets[0]
    if (!loopTarget) throw new Error('missing target')
    await expect(resolveTarget(loopTarget, '.env.schema', loop)).rejects.toThrow(
      /Could not read \.env/,
    )

    const outside = await tempDir()
    const linked = await tempDir()
    await writeFile(join(outside, 'secret'), `DATABASE_URL_STAGING=${SECRET_URL}\n`)
    await writeProject(linked, { '.env.schema': 'DATABASE_URL_STAGING=\n' })
    await symlink(join(outside, 'secret'), join(linked, '.env'))
    const linkedText = await readSchemaFile(linked, '.env.schema')
    const linkedTarget = discoverTargets({ config, schemaText: linkedText, env: {} }).targets[0]
    if (!linkedTarget) throw new Error('missing target')
    await expect(resolveTarget(linkedTarget, '.env.schema', linked)).rejects.toThrow(
      /must stay inside the project/,
    )

    const directory = await tempDir()
    await writeProject(directory, { '.env.schema': 'DATABASE_URL_STAGING=\n' })
    await mkdir(join(directory, '.env'))
    const directoryText = await readSchemaFile(directory, '.env.schema')
    const directoryTarget = discoverTargets({
      config,
      schemaText: directoryText,
      env: {},
    }).targets[0]
    if (!directoryTarget) throw new Error('missing target')
    await expect(resolveTarget(directoryTarget, '.env.schema', directory)).rejects.toThrow(
      /\.env is not a file/,
    )

    const huge = await tempDir()
    await writeProject(huge, { '.env.schema': 'DATABASE_URL_STAGING=\n' })
    await writeFile(join(huge, '.env'), Buffer.alloc(1_000_001, 0x61))
    const hugeText = await readSchemaFile(huge, '.env.schema')
    const hugeTarget = discoverTargets({ config, schemaText: hugeText, env: {} }).targets[0]
    if (!hugeTarget) throw new Error('missing target')
    await expect(resolveTarget(hugeTarget, '.env.schema', huge)).rejects.toThrow(/too large/)

    const hidden = await tempDir()
    await writeProject(hidden, {
      '.env.schema': 'DATABASE_URL_STAGING=\n',
      '.env': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    await chmod(join(hidden, '.env'), 0o000)
    try {
      const hiddenText = await readSchemaFile(hidden, '.env.schema')
      const hiddenTarget = discoverTargets({ config, schemaText: hiddenText, env: {} }).targets[0]
      if (!hiddenTarget) throw new Error('missing target')
      await expect(resolveTarget(hiddenTarget, '.env.schema', hidden)).rejects.toThrow(EnvError)
    } finally {
      await chmod(join(hidden, '.env'), 0o644)
    }

    const bom = await tempDir()
    await writeFile(
      join(bom, '.env.schema'),
      `\uFEFF# @currentEnv=preview\nDATABASE_URL_STAGING=\n`,
    )
    await writeFile(join(bom, '.env.preview'), `\uFEFFDATABASE_URL_STAGING=${SECRET_URL}\n`)
    const bomText = await readSchemaFile(bom, '.env.schema')
    const bomTarget = discoverTargets({ config, schemaText: bomText, env: {} }).targets[0]
    if (!bomTarget) throw new Error('missing target')
    expect((await resolveTarget(bomTarget, '.env.schema', bom)).url).toBe(SECRET_URL)
  })
})

describe('schema file stat failures', () => {
  it('uses the configured object when targets are set', () => {
    const custom: SandpiperConfig = {
      ...config,
      targets: { Staging: { key: 'DATABASE_URL_STAGING' } },
    }
    const found = discoverTargets({
      config: custom,
      schemaText: `DATABASE_URL_STAGING=${SECRET_URL}\n`,
      env: {},
    })
    expect(found.targets).toHaveLength(1)
  })
})
