import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseSandpiperConfig } from '../src/config.ts'
import { EnvError } from '../src/errors.ts'
import {
  classifyValue,
  discoverTargets,
  isOpRef,
  missingTargetsMessage,
  parseSchema,
  readSchemaFile,
  resolveTarget,
  shellOverrideWarnings,
  shownSecret,
} from '../src/schema.ts'
import {
  capture,
  makeProject,
  MASKED_URL,
  OP_REF,
  SECRET_URL,
  tempDir,
  writeProject,
} from './support/harness.ts'
import { onSync } from './support/state.ts'

const config = parseSandpiperConfig(undefined)

describe('classifyValue', () => {
  it('resolves an op:// reference anywhere in the expression', () => {
    expect(classifyValue(`fallback(${OP_REF})`)).toEqual({ kind: 'op', ref: OP_REF })
    expect(classifyValue(OP_REF)).toEqual({ kind: 'op', ref: OP_REF })
  })

  it('treats a plain or quoted URI as literal and a blank as empty', () => {
    expect(classifyValue(SECRET_URL)).toEqual({ kind: 'literal', value: SECRET_URL })
    expect(classifyValue(`'${SECRET_URL}'`)).toEqual({ kind: 'literal', value: SECRET_URL })
    expect(classifyValue('   ')).toEqual({ kind: 'empty' })
  })

  it('rejects a varlock function and an op: value that is not a reference', () => {
    expect(classifyValue('fn(nope)')).toEqual({ kind: 'unsupported' })
    expect(classifyValue('op:not-a-reference')).toEqual({ kind: 'unsupported' })
    expect(classifyValue('op://vault/../item')).toEqual({ kind: 'unsupported' })
    expect(isOpRef(`op://${'a'.repeat(500)}`)).toBe(false)
  })
})

describe('parseSchema sensitivity', () => {
  it('marks items from @sensitive, and from the header default unless opted out', () => {
    const marked = parseSchema(
      '# @sensitive\nDATABASE_URL_STAGING=postgresql://db.example/app\nPLAIN=postgresql://db.example/other\n',
    )
    expect(marked.items.get('DATABASE_URL_STAGING')?.decorators).toMatch(/@sensitive/)
    expect(marked.defaultSensitive).toBe(false)
    const header = parseSchema(
      '# @defaultSensitive=true\n# @sensitive=false\nVISIBLE=postgresql://db.example/app\nHIDDEN=postgresql://db.example/other\n',
    )
    expect(header.defaultSensitive).toBe(true)
  })

  it('throws when the file has more than 20_000 lines', () => {
    expect(() => parseSchema(`${'KEY=value\n'.repeat(20_001)}`)).toThrow(EnvError)
    expect(() => parseSchema(`${'KEY=value\n'.repeat(20_001)}`)).toThrow(/too many lines/)
  })
})

describe('readSchemaFile', () => {
  it('returns null when the file is missing and strips a leading BOM', async () => {
    const cwd = await tempDir()
    expect(await readSchemaFile(cwd, '.env.schema')).toBeNull()
    await writeFile(join(cwd, '.env.schema'), '\uFEFFKEY=value\n')
    expect(await readSchemaFile(cwd, '.env.schema')).toBe('KEY=value\n')
  })

  it('rejects a path or symlink outside the project, a non-file, and a file over 1_000_000 bytes', async () => {
    const cwd = await tempDir()
    await expect(readSchemaFile(cwd, '../outside.env')).rejects.toThrow(/inside the project/)
    const outside = await tempDir()
    await writeFile(join(outside, 'schema'), 'KEY=value\n')
    await symlink(join(outside, 'schema'), join(cwd, '.env.schema'))
    await expect(readSchemaFile(cwd, '.env.schema')).rejects.toThrow(/inside the project/)

    const directory = await tempDir()
    await mkdir(join(directory, '.env.schema'))
    await expect(readSchemaFile(directory, '.env.schema')).rejects.toThrow(/is not a file/)

    const huge = await tempDir()
    await writeFile(join(huge, '.env.schema'), Buffer.alloc(1_000_001, 0x61))
    await expect(readSchemaFile(huge, '.env.schema')).rejects.toThrow(/too large/)
  })

  it('reads the schema and env files of a project reached through a symlinked directory', async () => {
    const real = await tempDir()
    await writeProject(real, {
      '.env.schema': '# @currentEnv=preview\nDATABASE_URL_STAGING=\n',
      '.env.preview': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    const linked = join(await tempDir(), 'project')
    await symlink(real, linked)

    const schemaText = await readSchemaFile(linked, '.env.schema')
    expect(schemaText).toContain('DATABASE_URL_STAGING=')
    const target = discoverTargets({ config, schemaText, env: {} }).targets[0]
    if (!target) throw new Error('missing target')
    const resolved = await resolveTarget(target, '.env.schema', linked)
    expect(resolved.url).toBe(SECRET_URL)
    expect(resolved.masked).toBe(MASKED_URL)

    const outside = await tempDir()
    await writeFile(join(outside, 'schema'), `DATABASE_URL_STAGING=${SECRET_URL}\n`)
    await symlink(join(outside, 'schema'), join(real, 'escape.schema'))
    await expect(readSchemaFile(linked, 'escape.schema')).rejects.toThrow(/inside the project/)
    await symlink(join(outside, 'schema'), join(real, '.env'))
    await expect(resolveTarget(target, '.env.schema', linked)).rejects.toThrow(
      /\.env must stay inside the project/,
    )
  })

  it('keeps a project directory that cannot be resolved as given', async () => {
    const gone = join(await tempDir(), 'gone')
    expect(await readSchemaFile(gone, '.env.schema')).toBeNull()
  })

  it('reports a schema path that cannot be read', async () => {
    const cwd = await tempDir()
    const hidden = join(cwd, 'hidden')
    await mkdir(hidden)
    await writeFile(join(hidden, 'schema'), 'KEY=value\n')
    await chmod(hidden, 0o000)
    try {
      await expect(readSchemaFile(cwd, 'hidden/schema')).rejects.toThrow(/Could not read/)
    } finally {
      await chmod(hidden, 0o755)
    }
  })
})

describe('discoverTargets', () => {
  it('lets a non-empty process value win and treats an empty string as unset', () => {
    const schemaText = `DATABASE_URL_STAGING_UNPOOLED=${OP_REF}\n`
    const fromEnv = discoverTargets({
      config,
      schemaText,
      env: { DATABASE_URL_STAGING_UNPOOLED: SECRET_URL },
    })
    expect(fromEnv.targets[0]?.value).toEqual({ kind: 'literal', value: SECRET_URL })
    const fromSchema = discoverTargets({
      config,
      schemaText,
      env: { DATABASE_URL_STAGING_UNPOOLED: '   ' },
    })
    expect(fromSchema.targets[0]?.value).toEqual({ kind: 'op', ref: OP_REF })
  })

  it('discovers names that exist only in the environment', () => {
    const found = discoverTargets({
      config,
      schemaText: null,
      env: { DATABASE_URL_STAGING: SECRET_URL },
    })
    expect(found.targets).toHaveLength(1)
    expect(found.targets[0]?.sensitive).toBeNull()
    expect(found.targets[0]?.bare).toBe(true)
    expect(found.warnings[0]).toMatch(/without an unpooled URL/)
  })

  it('prefers the unpooled name and warns for a bare name on staging and production', () => {
    const both = discoverTargets({
      config,
      schemaText: [
        `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}`,
        'DATABASE_URL_STAGING=postgresql://user:secret@db.example/bare',
      ].join('\n'),
      env: {},
    })
    expect(both.targets[0]?.key).toBe('DATABASE_URL_STAGING_UNPOOLED')
    expect(both.warnings.some((warning) => warning.includes('without an unpooled'))).toBe(false)

    const bare = discoverTargets({
      config,
      schemaText: [
        'DATABASE_URL_STAGING=postgresql://user:secret@db.example/stage',
        'DATABASE_URL_PRODUCTION=postgresql://user:secret@db.example/prod',
      ].join('\n'),
      env: {},
    })
    expect(
      bare.warnings.filter((warning) => warning.includes('without an unpooled URL')),
    ).toHaveLength(2)
  })

  it('omits a target whose unpooled and bare values are both unusable', () => {
    const found = discoverTargets({
      config,
      schemaText: 'DATABASE_URL_STAGING_UNPOOLED=nope\nDATABASE_URL_STAGING=also-nope\n',
      env: {},
    })
    expect(found.targets).toEqual([])
    expect(found.warnings.join('\n')).toMatch(/Staging/)
    expect(found.warnings.join('\n')).toMatch(/DATABASE_URL_STAGING_UNPOOLED/)
  })

  it('replaces the convention with sandpiper.targets', () => {
    const explicit = parseSandpiperConfig({
      targets: {
        Qa: 'QA_URL',
        Production: { key: 'PROD_URL' },
        Staging: { key: 'STAGE_URL', requiresMerge: true },
        Skipped: 'MISSING',
      },
    })
    const found = discoverTargets({
      config: explicit,
      schemaText: null,
      env: {
        QA_URL: SECRET_URL,
        PROD_URL: SECRET_URL,
        STAGE_URL: OP_REF,
        DATABASE_URL_STAGING_UNPOOLED: SECRET_URL,
      },
    })
    expect(found.targets.map((target) => target.label)).toEqual(['Qa', 'Production', 'Staging'])
    expect(found.targets.find((target) => target.label === 'Qa')?.requiresMerge).toBe(false)
    expect(found.targets.find((target) => target.label === 'Production')?.requiresMerge).toBe(true)
    expect(found.targets.find((target) => target.label === 'Staging')?.requiresMerge).toBe(true)
    expect(found.warnings.join('\n')).toMatch(/MISSING \(named in package\.json but not usable\)/)
    expect(missingTargetsMessage(explicit)).toMatch(/sandpiper\.targets/)
  })

  it('uses the custom missing-target sentence when the names are not the defaults', () => {
    const custom = parseSandpiperConfig({ dbEnvVar: 'DB_URL', schemaFile: 'env/schema.txt' })
    expect(missingTargetsMessage(custom)).toMatch(/DB_URL_<TARGET>_UNPOOLED/)
    expect(missingTargetsMessage(config)).toMatch(/DATABASE_URL_STAGING_UNPOOLED/)
  })

  it('warns for an unsupported expression and skips it', () => {
    const found = discoverTargets({
      config,
      schemaText: 'DATABASE_URL_STAGING_UNPOOLED=fn(nope)\n',
      env: {},
    })
    expect(found.targets).toEqual([])
    expect(found.warnings[0]).toMatch(/varlock expression/)
  })
})

describe('shownSecret and shell overrides', () => {
  it('shows an op reference, a blank schema value, and a masked literal', () => {
    expect(shownSecret({ kind: 'op', ref: OP_REF })).toBe(OP_REF)
    expect(shownSecret({ kind: 'envfile' })).toBe('(env file)')
    expect(shownSecret({ kind: 'literal', value: SECRET_URL })).toBe('(set)')
    expect(shownSecret({ kind: 'literal', value: 'postgresql://db.example/app' })).toBe('(set)')
  })

  it('warns without a host, shows an op reference, and does not clear the variable', () => {
    expect(shellOverrideWarnings('DATABASE_URL', '.env.schema', {})).toEqual([])
    const literal = shellOverrideWarnings('DATABASE_URL', '.env.schema', {
      DATABASE_URL: SECRET_URL,
    })
    expect(literal[0]).toContain('DATABASE_URL is set in this shell.')
    expect(literal[0]).not.toContain(MASKED_URL)
    expect(literal[0]).not.toContain('user:secret')
    expect(literal[1]).toMatch(/Unset it/)
    const reference = shellOverrideWarnings('DATABASE_URL', '.env.schema', { DATABASE_URL: OP_REF })
    expect(reference[0]).toContain(OP_REF)
    expect(reference[0]).not.toContain('(unparseable URI)')
    const bare = shellOverrideWarnings('DATABASE_URL', '.env.schema', {
      DATABASE_URL: 'postgresql://db.example/app',
    })
    expect(bare[0]).not.toContain('postgresql://db.example/app')
    expect(bare[0]).toContain('DATABASE_URL is set in this shell.')
  })
})

describe('resolveTarget', () => {
  it('returns an op secret without printing it', async () => {
    onSync((call) => (call.file === 'op' ? { status: 0, stdout: `${SECRET_URL}\n` } : undefined))
    const found = discoverTargets({
      config,
      schemaText: `DATABASE_URL_STAGING_UNPOOLED=${OP_REF}\n`,
      env: {},
    })
    const target = found.targets[0]
    if (!target) throw new Error('missing target')
    const captured = await capture(async () => {
      const resolved = await resolveTarget(target, '.env.schema', await tempDir())
      expect(resolved.url).toBe(SECRET_URL)
      expect(resolved.masked).toBe(MASKED_URL)
    })
    expect(captured.text).not.toContain(SECRET_URL)
    expect(captured.text).not.toContain('user:secret')
  })

  it('explains a missing op binary, a failed read, and an empty secret', async () => {
    const found = discoverTargets({
      config,
      schemaText: `DATABASE_URL_STAGING_UNPOOLED=${OP_REF}\n`,
      env: {},
    })
    const target = found.targets[0]
    if (!target) throw new Error('missing target')
    const cwd = await tempDir()
    onSync((call) =>
      call.file === 'op'
        ? { error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }
        : undefined,
    )
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(
      /`op`\) is not installed/,
    )
    onSync((call) =>
      call.file === 'op' ? { status: 1, stderr: `denied ${SECRET_URL}` } : undefined,
    )
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(/op read/)
    try {
      await resolveTarget(target, '.env.schema', cwd)
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain('user:secret')
    }
    onSync((call) => (call.file === 'op' ? { status: 0, stdout: '   ' } : undefined))
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(/was empty/)
  })

  it('reads env files after the pick, in order, and ignores blank quotes', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, {
      '.env.schema': '# @currentEnv=preview\n# @sensitive\nDATABASE_URL_STAGING=\n',
      '.env': 'DATABASE_URL_STAGING=postgresql://user:secret@db.example/base\n',
      '.env.local': 'DATABASE_URL_STAGING=""\n',
      '.env.preview': 'DATABASE_URL_STAGING=postgresql://user:secret@db.example/preview\n',
      '.env.preview.local': "DATABASE_URL_STAGING=''\n",
    })
    const schemaText = await readSchemaFile(cwd, '.env.schema')
    const found = discoverTargets({ config, schemaText, env: {} })
    const target = found.targets[0]
    if (!target) throw new Error('missing target')
    expect(shownSecret(target.value)).toBe('(env file)')
    const resolved = await resolveTarget(target, '.env.schema', cwd)
    expect(resolved.url).toBe('postgresql://user:secret@db.example/preview')
  })

  it('resolves @currentEnv from $VAR and from VARLOCK_ENV', async () => {
    for (const header of ['# @currentEnv=$APP_ENV', '# @currentEnv=$VARLOCK_ENV']) {
      const cwd = await tempDir()
      await writeProject(cwd, {
        '.env.schema': `${header}\nDATABASE_URL_STAGING=\n`,
        '.env': 'DATABASE_URL_STAGING=postgresql://user:secret@db.example/base\n',
        '.env.preview': 'DATABASE_URL_STAGING=postgresql://user:secret@db.example/preview\n',
      })
      const previousApp = process.env.APP_ENV
      const previousVarlock = process.env.VARLOCK_ENV
      process.env.APP_ENV = 'preview'
      process.env.VARLOCK_ENV = 'preview'
      try {
        const schemaText = await readSchemaFile(cwd, '.env.schema')
        const found = discoverTargets({ config, schemaText, env: {} })
        const target = found.targets[0]
        if (!target) throw new Error('missing target')
        const resolved = await resolveTarget(target, '.env.schema', cwd)
        expect(resolved.url).toContain('/preview')
      } finally {
        if (previousApp === undefined) delete process.env.APP_ENV
        else process.env.APP_ENV = previousApp
        if (previousVarlock === undefined) delete process.env.VARLOCK_ENV
        else process.env.VARLOCK_ENV = previousVarlock
      }
    }
  })

  it('throws when the picked file value is not a URI or op reference', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, {
      '.env.schema': 'DATABASE_URL_STAGING=\n',
      '.env': 'DATABASE_URL_STAGING=not-a-uri\n',
    })
    const schemaText = await readSchemaFile(cwd, '.env.schema')
    const found = discoverTargets({ config, schemaText, env: {} })
    const target = found.targets[0]
    if (!target) throw new Error('missing target')
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(
      /not a URI or an op:\/\/ reference/,
    )
  })

  it('resolves extras for the picked target and warns for each miss', async () => {
    const custom = parseSandpiperConfig({ extraEnvVars: ['SHADOW_URL'] })
    const cwd = await makeProject()
    await writeProject(cwd, {
      '.env.schema': [
        `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}`,
        'SHADOW_URL_STAGING=',
        'SHADOW_URL_PRODUCTION=postgresql://user:secret@db.example/prod-shadow',
        'OTHER_STAGING=fn(nope)',
      ].join('\n'),
      '.env': 'SHADOW_URL_STAGING=not-a-uri\n',
    })
    const schemaText = await readSchemaFile(cwd, '.env.schema')
    const found = discoverTargets({ config: custom, schemaText, env: {} })
    const target = found.targets[0]
    if (!target) throw new Error('missing target')
    const resolved = await resolveTarget(target, '.env.schema', cwd)
    expect(resolved.extras.SHADOW_URL).toBeUndefined()
    expect(resolved.warnings.join('\n')).toMatch(/not a URI or an op:\/\/ reference/)

    await writeProject(cwd, { '.env': `SHADOW_URL_STAGING=${SECRET_URL}\n` })
    const good = await resolveTarget(target, '.env.schema', cwd)
    expect(good.extras.SHADOW_URL).toBe(SECRET_URL)

    const unsupported = discoverTargets({
      config: parseSandpiperConfig({ extraEnvVars: ['OTHER'] }),
      schemaText: `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}\nOTHER_STAGING=fn(nope)\n`,
      env: {},
    })
    const other = unsupported.targets[0]
    if (!other) throw new Error('missing target')
    const skipped = await resolveTarget(other, '.env.schema', cwd)
    expect(skipped.extras.OTHER).toBeUndefined()
    expect(skipped.warnings.join('\n')).toMatch(/varlock expression/)

    const missing = discoverTargets({
      config: custom,
      schemaText: `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}\n`,
      env: {},
    })
    const bare = missing.targets[0]
    if (!bare) throw new Error('missing target')
    const absent = await resolveTarget(bare, '.env.schema', cwd)
    expect(absent.warnings.join('\n')).toMatch(/No SHADOW_URL_STAGING/)

    const blank = discoverTargets({
      config: custom,
      schemaText: `DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}\nSHADOW_URL_STAGING=\n`,
      env: {},
    })
    const empty = blank.targets[0]
    if (!empty) throw new Error('missing target')
    const missed = await resolveTarget(empty, '.env.schema', await tempDir())
    expect(missed.warnings.join('\n')).toMatch(/env file/)
  })
})
