import { describe, expect, it } from 'vitest'

import {
  isInside,
  isSafeBranch,
  isSafeRemote,
  parseSandpiperConfig,
  safeRelative,
} from '../src/config.ts'
import { ProjectError } from '../src/errors.ts'

describe('parseSandpiperConfig', () => {
  it('returns defaults when the key is absent', () => {
    expect(parseSandpiperConfig(undefined)).toEqual({
      migrationsDir: null,
      schemaFile: '.env.schema',
      dbEnvVar: 'DATABASE_URL',
      targets: null,
      extraEnvVars: [],
      baseBranch: null,
      remote: 'origin',
      commitMessage: 'chore: migrations',
    })
  })

  it('rejects a non-object', () => {
    expect(() => parseSandpiperConfig([])).toThrow(ProjectError)
    expect(() => parseSandpiperConfig('sandpiper')).toThrow(/must be an object/)
  })

  it('rejects each invalid field', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ migrationsDir: 1 }, /migrationsDir must be a relative path/],
      [{ migrationsDir: '../outside' }, /migrationsDir must be a relative path/],
      [{ schemaFile: '/etc/passwd' }, /schemaFile must be a relative path/],
      [{ dbEnvVar: '1BAD' }, /dbEnvVar must be an environment variable name/],
      [{ targets: [] }, /targets must be an object/],
      [{ targets: { '   ': 'DATABASE_URL' } }, /label Sandpiper cannot show/],
      [{ targets: { Staging: 'not-an-identifier' } }, /must name an environment variable/],
      [{ targets: { Staging: { nope: true } } }, /variable name or \{ key, requiresMerge \}/],
      [{ targets: { Staging: { key: 'DATABASE_URL', requiresMerge: 'yes' } } }, /requiresMerge/],
      [{ extraEnvVars: 'DATABASE_URL' }, /extraEnvVars must be an array/],
      [{ extraEnvVars: Array.from({ length: 21 }, (_, index) => `VAR_${index}`) }, /more than 20/],
      [{ extraEnvVars: ['bad-name'] }, /environment variable names/],
      [{ baseBranch: 'foo..bar' }, /baseBranch must be a branch name/],
      [{ remote: '-origin' }, /remote must be a git remote name/],
      [{ commitMessage: 1 }, /commitMessage must be a string/],
      [{ commitMessage: '   ' }, /commitMessage is empty/],
    ]
    for (const [value, pattern] of cases) {
      expect(() => parseSandpiperConfig(value)).toThrow(pattern)
    }
  })

  it('skips prototype labels and rejects a repeated cleaned label', () => {
    const parsed = parseSandpiperConfig(
      JSON.parse(
        '{"targets":{"__proto__":"DATABASE_URL","constructor":"OTHER","prototype":"THIRD","Staging":"STAGING_URL"}}',
      ),
    )
    expect(parsed.targets).toEqual({ Staging: { key: 'STAGING_URL' } })
    expect(() => parseSandpiperConfig({ targets: { Staging: 'ONE', ' Staging': 'TWO' } })).toThrow(
      /repeats the label "Staging"/,
    )
  })

  it('keeps a custom commit message and trims it to 200 characters', () => {
    const long = `chore: ${'m'.repeat(250)}`
    const parsed = parseSandpiperConfig({
      commitMessage: `\u0000${long}`,
      remote: 'upstream',
      baseBranch: 'develop',
      migrationsDir: './db/migrations/',
      extraEnvVars: ['SHADOW', 'SHADOW', 'DIRECT_URL'],
    })
    expect(parsed.commitMessage).toHaveLength(200)
    expect(parsed.commitMessage.startsWith('chore:')).toBe(true)
    expect(parsed.remote).toBe('upstream')
    expect(parsed.baseBranch).toBe('develop')
    expect(parsed.migrationsDir).toBe('db/migrations')
    expect(parsed.extraEnvVars).toEqual(['SHADOW', 'DIRECT_URL'])
  })

  it('defaults requiresMerge only through the target reader when the field is omitted', () => {
    const parsed = parseSandpiperConfig({
      targets: {
        Production: { key: 'PROD' },
        Staging: { key: 'STAGE', requiresMerge: false },
      },
    })
    expect(parsed.targets?.Production).toEqual({ key: 'PROD' })
    expect(parsed.targets?.Staging).toEqual({ key: 'STAGE', requiresMerge: false })
  })
})

describe('path and branch guards', () => {
  it('rejects unsafe relative paths', () => {
    expect(safeRelative('')).toBeNull()
    expect(safeRelative('a'.repeat(201))).toBeNull()
    expect(safeRelative('a\u0000b')).toBeNull()
    expect(safeRelative('a\\b')).toBeNull()
    expect(safeRelative('.')).toBeNull()
    expect(safeRelative('foo/../bar')).toBeNull()
    expect(safeRelative('-secret')).toBeNull()
    expect(safeRelative('./db/migrations/')).toBe('db/migrations')
  })

  it('accepts a normal branch and remote and rejects the closed set', () => {
    expect(isSafeBranch('feature')).toBe(true)
    expect(isSafeBranch('foo..bar')).toBe(false)
    expect(isSafeBranch('feature/')).toBe(false)
    expect(isSafeBranch('foo@{bar')).toBe(false)
    expect(isSafeBranch('feat~1')).toBe(false)
    expect(isSafeRemote('origin')).toBe(true)
    expect(isSafeRemote('-origin')).toBe(false)
  })

  it('knows when a path stays inside a root', () => {
    expect(isInside('/work/app', '/work/app/src')).toBe(true)
    expect(isInside('/work/app', '/work/other')).toBe(false)
  })
})
