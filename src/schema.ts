import { spawnSync } from 'node:child_process'
import { realpath, readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import { isInside } from './config.ts'
import { EnvError } from './errors.ts'
import { maskUri, redactUrls, sanitizeDisplay } from './mask.ts'

import type { SandpiperConfig } from './config.ts'

export type Classified =
  | { kind: 'op'; ref: string }
  | { kind: 'literal'; value: string }
  | { kind: 'empty' }
  | { kind: 'unsupported' }

export type SchemaItem = {
  key: string
  raw: string
  decorators: string
  line: number
}

export type ParsedSchema = {
  items: Map<string, SchemaItem>
  defaultSensitive: boolean
}

export type ExtraValue = {
  name: string
  key: string
  value: Classified
  missing: boolean
}

export type Target = {
  label: string
  key: string
  token: string
  value: Extract<Classified, { kind: 'op' | 'literal' }>
  sensitive: boolean | null
  requiresMerge: boolean
  bare: boolean
  extras: ExtraValue[]
}

const OP_REF = /^op:\/\/[A-Za-z0-9][A-Za-z0-9._~:/?#@!$&*+,;=%|-]*$/

export function isOpRef(value: string): boolean {
  return (
    value.length <= 500 && OP_REF.test(value) && !value.includes('..') && !value.startsWith('-')
  )
}

// `op://` anywhere in the expression (including inside op() or fallback()) is
// resolved with `op read`. A plain or quoted URI is used as text. Anything else
// is a varlock function this tool does not run.
export function classifyValue(raw: string): Classified {
  const op = /op:\/\/[^\s"')]+/.exec(raw)
  const ref = op?.[0]
  if (ref) {
    if (!isOpRef(ref)) return { kind: 'unsupported' }
    return { kind: 'op', ref }
  }
  const literal = raw.replace(/^(['"])(.*)\1$/, '$2').trim()
  if (!literal) return { kind: 'empty' }
  if (/^[a-z][a-z0-9+.-]*:/i.test(literal)) {
    if (literal.toLowerCase().startsWith('op:')) return { kind: 'unsupported' }
    return { kind: 'literal', value: literal }
  }
  return { kind: 'unsupported' }
}

export function parseSchema(text: string): ParsedSchema {
  const items = new Map<string, SchemaItem>()
  let pending: string[] = []
  let defaultSensitive = false
  const lines = text.split(/\r?\n/)
  if (lines.length > 20_000) {
    throw new EnvError('The schema file has too many lines.', 1)
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').trim()
    if (!line) {
      pending = []
      continue
    }
    if (line.startsWith('#')) {
      if (items.size === 0 && /@defaultSensitive=true\b/.test(line)) defaultSensitive = true
      pending.push(line)
      continue
    }
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      items.set(match[1], {
        key: match[1],
        raw: match[2].trim(),
        decorators: pending.join(' '),
        line: index + 1,
      })
    }
    pending = []
  }
  return { items, defaultSensitive }
}

export function labelFromToken(token: string): string {
  return token
    .toLowerCase()
    .split('_')
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

export function tokenFromLabel(label: string): string {
  return label
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .toUpperCase()
}

export function isProductionLabel(label: string): boolean {
  return /^production$/i.test(label.trim())
}

export async function readSchemaFile(cwd: string, schemaFile: string): Promise<string | null> {
  const root = resolve(cwd)
  const absolute = resolve(root, schemaFile)
  if (!isInside(root, absolute)) {
    throw new EnvError('The schema file must stay inside the project.', 1)
  }
  let real = absolute
  try {
    real = await realpath(absolute)
  } catch (error) {
    if (isMissing(error)) return null
    throw new EnvError(`Could not read ${schemaFile}.`, 1)
  }
  if (!isInside(root, real)) {
    throw new EnvError('The schema file must stay inside the project.', 1)
  }
  let info: { isFile: () => boolean; size: number }
  try {
    info = await stat(real)
  } catch (error) {
    if (isMissing(error)) return null
    throw new EnvError(`Could not read ${schemaFile}.`, 1)
  }
  if (!info.isFile()) throw new EnvError(`${schemaFile} is not a file.`, 1)
  if (info.size > 1_000_000) throw new EnvError(`${schemaFile} is too large to read.`, 1)
  const text = await readFile(real, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function discoverTargets(input: {
  config: SandpiperConfig
  schemaText: string | null
  env: NodeJS.ProcessEnv
}): { targets: Target[]; warnings: string[] } {
  const schema = input.schemaText ? parseSchema(input.schemaText) : emptySchema()
  const warnings: string[] = []
  const targets = input.config.targets
    ? explicitTargets(input, schema, warnings)
    : conventionTargets(input, schema, warnings)
  for (const target of targets) {
    target.extras = extrasFor(target.token, input, schema)
  }
  return { targets, warnings }
}

export function missingTargetsMessage(config: SandpiperConfig): string {
  if (config.targets) {
    return 'None of the "sandpiper.targets" variables in package.json is usable.'
  }
  if (config.dbEnvVar === 'DATABASE_URL' && config.schemaFile === '.env.schema') {
    return [
      'No staging or production database URL is set.',
      'Set DATABASE_URL_STAGING_UNPOOLED or DATABASE_URL_STAGING, and/or',
      'DATABASE_URL_PRODUCTION_UNPOOLED or DATABASE_URL_PRODUCTION,',
      'or add DATABASE_URL_<TARGET>_UNPOOLED to .env.schema.',
    ].join(' ')
  }
  return `No database target is available. Add ${config.dbEnvVar}_<TARGET>_UNPOOLED to the environment or to ${config.schemaFile}, or name targets in package.json under "sandpiper.targets".`
}

export function shellOverrideWarnings(
  dbEnvVar: string,
  schemaFile: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const value = envValue(env, dbEnvVar)
  if (value === undefined) return []
  const shown = value.toLowerCase().startsWith('op://')
    ? sanitizeDisplay(value, 180)
    : maskUri(value)
  return [
    `${dbEnvVar} is set in this shell (${shown}). varlock lets it win over ${schemaFile}, so a dev server would push schema changes straight to that database.`,
    'Unset it unless you mean to develop against it.',
  ]
}

export async function resolveTarget(
  target: Target,
  schemaFile: string,
): Promise<{ url: string; masked: string; extras: Record<string, string>; warnings: string[] }> {
  const url = await resolveClassified(target.value, target.key)
  const extras: Record<string, string> = {}
  const warnings: string[] = []
  for (const extra of target.extras) {
    if (extra.missing || extra.value.kind === 'empty') {
      warnings.push(
        `No ${extra.key} in ${schemaFile}; the project's own ${extra.name} will be used.`,
      )
      continue
    }
    if (extra.value.kind === 'unsupported') {
      warnings.push(
        `${extra.key} is a varlock expression without an op:// reference or a plain URI, so it was not set.`,
      )
      continue
    }
    extras[extra.name] = await resolveClassified(extra.value, extra.key)
  }
  return { url, masked: maskUri(url), extras, warnings }
}

export function shownSecret(value: Extract<Classified, { kind: 'op' | 'literal' }>): string {
  return value.kind === 'op' ? value.ref : maskUri(value.value)
}

function explicitTargets(
  input: { config: SandpiperConfig; env: NodeJS.ProcessEnv },
  schema: ParsedSchema,
  warnings: string[],
): Target[] {
  const targets: Target[] = []
  const specs = input.config.targets
  if (!specs) return targets
  for (const [label, spec] of Object.entries(specs)) {
    const token = tokenFromLabel(label)
    const resolved = resolveKey(spec.key, input.env, schema, warnings, { blockMessage: true })
    if (!resolved) {
      warnings.push(`${spec.key} (named in package.json but not usable)`)
      continue
    }
    if (resolved.value.kind !== 'op' && resolved.value.kind !== 'literal') continue
    targets.push({
      label,
      key: spec.key,
      token,
      value: resolved.value,
      sensitive: resolved.sensitive,
      requiresMerge: spec.requiresMerge ?? isProductionLabel(label),
      bare: false,
      extras: [],
    })
  }
  return targets
}

function conventionTargets(
  input: { config: SandpiperConfig; env: NodeJS.ProcessEnv },
  schema: ParsedSchema,
  warnings: string[],
): Target[] {
  const unpooled = new Map<string, string>()
  const bare = new Map<string, string>()
  const prefix = `${input.config.dbEnvVar}_`
  const keys = new Set<string>(schema.items.keys())
  for (const key of Object.keys(input.env)) {
    if (key.startsWith(prefix)) keys.add(key)
  }
  const unpooledPattern = new RegExp(`^${escapeRegExp(prefix)}([A-Z0-9]+(?:_[A-Z0-9]+)*)_UNPOOLED$`)
  const barePattern = new RegExp(`^${escapeRegExp(prefix)}([A-Z0-9]+(?:_[A-Z0-9]+)*)$`)
  for (const key of keys) {
    const unpooledToken = unpooledPattern.exec(key)?.[1]
    if (unpooledToken) {
      unpooled.set(unpooledToken, key)
      continue
    }
    const bareToken = barePattern.exec(key)?.[1]
    if (bareToken && !bareToken.endsWith('_UNPOOLED')) bare.set(bareToken, key)
  }

  const tokens = [...new Set([...unpooled.keys(), ...bare.keys()])].toSorted((left, right) => {
    return rankToken(left) - rankToken(right) || left.localeCompare(right)
  })
  const targets: Target[] = []
  for (const token of tokens) {
    const unpooledKey = unpooled.get(token)
    const bareKey = bare.get(token)
    const chosen = choosePair(token, unpooledKey, bareKey, input.env, schema, warnings)
    if (!chosen) continue
    const label = labelFromToken(token)
    targets.push({
      label,
      key: chosen.key,
      token,
      value: chosen.value,
      sensitive: chosen.sensitive,
      requiresMerge: isProductionLabel(label),
      bare: chosen.bare,
      extras: [],
    })
    if (chosen.bare) {
      warnings.push(
        `Using ${chosen.key} without an unpooled URL. Migrations should use an unpooled connection.`,
      )
    }
  }
  return targets
}

function choosePair(
  token: string,
  unpooledKey: string | undefined,
  bareKey: string | undefined,
  env: NodeJS.ProcessEnv,
  schema: ParsedSchema,
  warnings: string[],
): {
  key: string
  value: Extract<Classified, { kind: 'op' | 'literal' }>
  sensitive: boolean | null
  bare: boolean
} | null {
  if (unpooledKey) {
    const resolved = resolveKey(unpooledKey, env, schema, warnings, { blockMessage: true })
    if (resolved?.value.kind === 'op' || resolved?.value.kind === 'literal') {
      return { key: unpooledKey, value: resolved.value, sensitive: resolved.sensitive, bare: false }
    }
  }
  if (bareKey) {
    const resolved = resolveKey(bareKey, env, schema, warnings, { blockMessage: true })
    if (resolved?.value.kind === 'op' || resolved?.value.kind === 'literal') {
      return { key: bareKey, value: resolved.value, sensitive: resolved.sensitive, bare: true }
    }
  }
  if (!unpooledKey && !bareKey) return null
  warnings.push(
    `${labelFromToken(token)} (${unpooledKey ?? bareKey} is not a URI or an op:// reference)`,
  )
  return null
}

function resolveKey(
  key: string,
  env: NodeJS.ProcessEnv,
  schema: ParsedSchema,
  warnings: string[],
  options: { blockMessage: boolean },
): { value: Classified; sensitive: boolean | null } | null {
  const item = schema.items.get(key)
  const sensitive = item ? itemIsSensitive(item, schema.defaultSensitive) : null
  const fromEnv = envValue(env, key)
  if (fromEnv !== undefined) {
    const classified = classifyValue(fromEnv)
    if (classified.kind === 'op' || classified.kind === 'literal') {
      return { value: classified, sensitive }
    }
    if (options.blockMessage) {
      warnings.push(
        `${key} is set in the environment but is not a URI or an op:// reference, so it was skipped.`,
      )
    }
    return { value: { kind: 'unsupported' }, sensitive }
  }
  if (!item) return null
  const classified = classifyValue(item.raw)
  if (classified.kind === 'empty') {
    warnings.push(`${key} (no value)`)
    return { value: classified, sensitive }
  }
  if (classified.kind === 'unsupported') {
    warnings.push(
      `${key} (value is a varlock expression without an op:// reference; Sandpiper can only resolve op:// references and plain URIs)`,
    )
    return { value: classified, sensitive }
  }
  return { value: classified, sensitive }
}

function extrasFor(
  token: string,
  input: { config: SandpiperConfig; env: NodeJS.ProcessEnv },
  schema: ParsedSchema,
): ExtraValue[] {
  if (!token) return []
  return input.config.extraEnvVars.map((name) => {
    const key = `${name}_${token}`
    const item = schema.items.get(key)
    const fromEnv = envValue(input.env, key)
    if (fromEnv !== undefined) {
      return { name, key, value: classifyValue(fromEnv), missing: false }
    }
    if (!item) return { name, key, value: { kind: 'empty' }, missing: true }
    return { name, key, value: classifyValue(item.raw), missing: false }
  })
}

function itemIsSensitive(item: SchemaItem, defaultSensitive: boolean): boolean {
  if (defaultSensitive) return !/@sensitive=false\b/.test(item.decorators)
  return /@sensitive\b(?!=false)/.test(item.decorators)
}

async function resolveClassified(
  value: Extract<Classified, { kind: 'op' | 'literal' }>,
  key: string,
): Promise<string> {
  if (value.kind === 'literal') return value.value
  return readOp(value.ref, key)
}

async function readOp(ref: string, key: string): Promise<string> {
  if (!isOpRef(ref)) {
    throw new EnvError(`Could not resolve ${key} because its op:// reference is not usable.`, 1)
  }
  const result = spawnSync('op', ['read', '--no-newline', ref], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024,
    timeout: 60_000,
  })
  if (result.error) {
    const code = errnoCode(result.error)
    if (code === 'ENOENT') {
      throw new EnvError(
        `Could not resolve ${key} (${ref}) because the 1Password CLI (\`op\`) is not installed.`,
        1,
      )
    }
    throw new EnvError(`Could not resolve ${key} (${ref}) with the 1Password CLI.`, 1)
  }
  if ((result.status ?? 1) !== 0) {
    const detail = sanitizeDisplay(redactUrls(result.stderr ?? ''), 180)
    throw new EnvError(
      `Could not resolve ${key} (${ref}) with the 1Password CLI (\`op read\`)${detail ? `: ${detail}` : ''}. Check that \`op\` is installed and signed in.`,
      1,
    )
  }
  const secret = (result.stdout ?? '').trim()
  if (!secret) throw new EnvError(`The 1Password reference for ${key} was empty.`, 1)
  return secret
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (!Object.hasOwn(env, key)) return undefined
  const value = env[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed
}

function emptySchema(): ParsedSchema {
  return { items: new Map(), defaultSensitive: false }
}

function rankToken(token: string): number {
  if (token === 'STAGING') return 0
  if (token === 'PRODUCTION') return 1
  return 2
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

function errnoCode(error: NodeJS.ErrnoException): string | undefined {
  return error.code
}
