import { relative, resolve, sep } from 'node:path'

import { ProjectError } from './errors.ts'

export type TargetSpec = {
  key: string
  requiresMerge?: boolean
}

export type SandpiperConfig = {
  migrationsDir: string | null
  schemaFile: string
  dbEnvVar: string
  targets: Record<string, TargetSpec> | null
  extraEnvVars: string[]
  baseBranch: string | null
  remote: string
  commitMessage: string
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

export const DEFAULT_CONFIG: SandpiperConfig = {
  migrationsDir: null,
  schemaFile: '.env.schema',
  dbEnvVar: 'DATABASE_URL',
  targets: null,
  extraEnvVars: [],
  baseBranch: null,
  remote: 'origin',
  commitMessage: 'chore: migrations',
}

/**
 * Validates the optional `sandpiper` key from the target project's package.json and fills in
 * `DEFAULT_CONFIG` for every key it leaves out. Throws a `ProjectError` that names the key on the
 * first invalid value: a path that leaves the project, a value that is not an environment variable
 * name, an unsafe branch or remote name, a repeated target label, or more than 20 `extraEnvVars`.
 * Target labels lose control characters and are cut to 80 characters, and `commitMessage` to 200.
 */
export function parseSandpiperConfig(value: unknown): SandpiperConfig {
  if (value === undefined) return { ...DEFAULT_CONFIG, extraEnvVars: [] }
  if (!isRecord(value)) throw new ProjectError('sandpiper in package.json must be an object.')

  return {
    migrationsDir: readOptionalPath(value.migrationsDir, 'sandpiper.migrationsDir'),
    schemaFile: readPath(value.schemaFile, 'sandpiper.schemaFile', DEFAULT_CONFIG.schemaFile),
    dbEnvVar: readIdentifier(value.dbEnvVar, 'sandpiper.dbEnvVar', DEFAULT_CONFIG.dbEnvVar),
    targets: readTargets(value.targets),
    extraEnvVars: readExtraEnvVars(value.extraEnvVars),
    baseBranch: readOptionalBranch(value.baseBranch),
    remote: readRemote(value.remote),
    commitMessage: readCommitMessage(value.commitMessage),
  }
}

/**
 * Normalizes a path relative to the project root, dropping a leading `./` and trailing slashes.
 * Returns `null` for any path that could leave the project or read as a command-line flag: an
 * absolute path, a `.` or `..` segment, an empty segment, a backslash, a NUL, a leading `-`, or
 * more than 200 characters.
 */
export function safeRelative(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 200) return null
  if (trimmed.includes('\0') || trimmed.includes('\\')) return null
  const normalized = trimmed.replace(/\/+$/g, '').replace(/^\.\//, '')
  if (!normalized || normalized === '.') return null
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null
  }
  if (segments[0]?.startsWith('-')) return null
  return segments.join('/')
}

/**
 * Reports whether a branch name is safe to pass to git as an argument. It must start with a letter
 * or digit, use only letters, digits, `.`, `_`, `/`, and `-`, and be at most 151 characters. Names
 * with `..`, `@{`, `~`, or a trailing `/` are refused.
 */
export function isSafeBranch(value: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,150}$/.test(value) &&
    !value.includes('..') &&
    !value.endsWith('/') &&
    !value.includes('@{') &&
    !value.includes('~') &&
    !value.startsWith('-')
  )
}

/**
 * Reports whether a git remote name is safe to pass to git as an argument: a letter or digit, then
 * up to 80 letters, digits, `.`, `_`, or `-`.
 */
export function isSafeRemote(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value)
}

/**
 * Reports whether `target` is `root` or a path below it, after both are resolved. Callers use it to
 * keep configured paths, and the real paths their symlinks point to, inside the project.
 */
export function isInside(root: string, target: string): boolean {
  const from = resolve(root)
  const to = resolve(target)
  const between = relative(from, to)
  return (
    between === '' ||
    (!between.startsWith(`..${sep}`) && between !== '..' && !between.startsWith('..'))
  )
}

function readOptionalPath(value: unknown, label: string): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string') throw new ProjectError(`${label} must be a relative path.`)
  const safe = safeRelative(value)
  if (!safe) throw new ProjectError(`${label} must be a relative path inside the project.`)
  return safe
}

function readPath(value: unknown, label: string, fallback: string): string {
  if (value === undefined) return fallback
  // Undefined already returned. A present value is a safe path or a thrown error.
  return readOptionalPath(value, label) as string
}

function readIdentifier(value: unknown, label: string, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new ProjectError(`${label} must be an environment variable name.`)
  }
  return value
}

function readTargets(value: unknown): Record<string, TargetSpec> | null {
  if (value === undefined) return null
  if (!isRecord(value)) throw new ProjectError('sandpiper.targets must be an object.')

  const targets: Record<string, TargetSpec> = {}
  for (const [label, spec] of Object.entries(value)) {
    if (label === '__proto__' || label === 'constructor' || label === 'prototype') continue
    const clean = sanitizeLabel(label)
    if (!clean) throw new ProjectError('sandpiper.targets has a label Sandpiper cannot show.')
    if (Object.hasOwn(targets, clean)) {
      throw new ProjectError(`sandpiper.targets repeats the label "${clean}".`)
    }
    targets[clean] = readTargetSpec(clean, spec)
  }
  return targets
}

function readTargetSpec(label: string, spec: unknown): TargetSpec {
  if (typeof spec === 'string') {
    if (!IDENTIFIER.test(spec)) {
      throw new ProjectError(`sandpiper.targets.${label} must name an environment variable.`)
    }
    return { key: spec }
  }
  if (!isRecord(spec) || typeof spec.key !== 'string' || !IDENTIFIER.test(spec.key)) {
    throw new ProjectError(
      `sandpiper.targets.${label} must be a variable name or { key, requiresMerge }.`,
    )
  }
  const target: TargetSpec = { key: spec.key }
  if (spec.requiresMerge !== undefined) {
    if (typeof spec.requiresMerge !== 'boolean') {
      throw new ProjectError(`sandpiper.targets.${label}.requiresMerge must be true or false.`)
    }
    target.requiresMerge = spec.requiresMerge
  }
  return target
}

function readExtraEnvVars(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new ProjectError('sandpiper.extraEnvVars must be an array.')
  if (value.length > 20) throw new ProjectError('sandpiper.extraEnvVars has more than 20 entries.')
  const names: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !IDENTIFIER.test(entry)) {
      throw new ProjectError('sandpiper.extraEnvVars entries must be environment variable names.')
    }
    if (!names.includes(entry)) names.push(entry)
  }
  return names
}

function readOptionalBranch(value: unknown): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !isSafeBranch(value)) {
    throw new ProjectError('sandpiper.baseBranch must be a branch name.')
  }
  return value
}

function readRemote(value: unknown): string {
  if (value === undefined) return DEFAULT_CONFIG.remote
  if (typeof value !== 'string' || !isSafeRemote(value)) {
    throw new ProjectError('sandpiper.remote must be a git remote name.')
  }
  return value
}

function readCommitMessage(value: unknown): string {
  if (value === undefined) return DEFAULT_CONFIG.commitMessage
  if (typeof value !== 'string') {
    throw new ProjectError('sandpiper.commitMessage must be a string.')
  }
  const cleaned = stripControls(value).trim()
  if (!cleaned) throw new ProjectError('sandpiper.commitMessage is empty.')
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned
}

function sanitizeLabel(value: string): string {
  return stripControls(value).trim().slice(0, 80)
}

function stripControls(value: string): string {
  let cleaned = ''
  for (const character of value) {
    const code = character.codePointAt(0)
    if (code === undefined || code < 32 || code === 127) continue
    cleaned += character
  }
  return cleaned
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
