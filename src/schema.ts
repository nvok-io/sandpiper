import { spawnSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { realpath, readFile, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'

import { isInside } from './config.ts'
import { EnvError } from './errors.ts'
import { maskUri, redactUrls, sanitizeDisplay } from './mask.ts'

import type { SandpiperConfig, TargetSpec } from './config.ts'

export type Classified =
  | { kind: 'op'; ref: string }
  | { kind: 'literal'; value: string }
  | { kind: 'envfile' }
  | { kind: 'empty' }
  | { kind: 'unsupported' }

// A blank schema item is not a value. It is resolved from env files after the
// operator picks the target. `empty` is still "nothing to use".
type Resolvable = Extract<Classified, { kind: 'op' | 'literal' | 'envfile' }>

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
  value: Resolvable
  sensitive: boolean | null
  requiresMerge: boolean
  bare: boolean
  extras: ExtraValue[]
}

const OP_REF = /^op:\/\/[A-Za-z0-9][A-Za-z0-9._~:/?#@!$&*+,;=%|-]*$/

/**
 * Reports whether a value is a usable 1Password `op://` reference that is safe to pass to
 * `op read`: at most 500 characters of reference-safe text, with no `..` and no leading `-`.
 */
export function isOpRef(value: string): boolean {
  return (
    value.length <= 500 && OP_REF.test(value) && !value.includes('..') && !value.startsWith('-')
  )
}

/**
 * Classifies a raw value from the environment or the schema. `op://` anywhere in the expression
 * (including inside op() or fallback()) is resolved with `op read`. A plain or quoted URI is used
 * as text, and a blank value is `empty`. Anything else is a varlock function this tool does not
 * run, so it is `unsupported`.
 */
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

/**
 * Parses schema text into its `KEY=value` items, each with the comment lines directly above it as
 * its decorators. A blank line clears those comments. `@defaultSensitive=true` in a comment before
 * the first item sets `defaultSensitive`. Throws an `EnvError` for more than 20,000 lines.
 */
export function parseSchema(text: string): ParsedSchema {
  const items = new Map<string, SchemaItem>()
  let pending: string[] = []
  let defaultSensitive = false
  const lines = text.split(/\r?\n/)
  if (lines.length > 20_000) {
    throw new EnvError('The schema file has too many lines.', 1)
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim()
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

/** Turns a target token into its menu label, as `STAGING` to `Staging` and `QA_EU` to `Qa Eu`. */
export function labelFromToken(token: string): string {
  return token
    .toLowerCase()
    .split('_')
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * Turns a target label into its token, as `Staging` to `STAGING` and `qa eu` to `QA_EU`. Each run
 * of other characters becomes one `_`.
 */
export function tokenFromLabel(label: string): string {
  return label
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .toUpperCase()
}

/**
 * Reports whether a label is `production`, ignoring case and surrounding spaces. Production
 * requires a merged pull request by default, and Migrate asks for an extra confirm.
 */
export function isProductionLabel(label: string): boolean {
  return /^production$/i.test(label.trim())
}

/**
 * Reads the schema file at `schemaFile` under the project in `cwd`, or returns `null` when the file
 * does not exist. A leading BOM is dropped. Throws an `EnvError` when the path, or a symlink along
 * it, leads outside the project, or when the file is not a regular file under 1 MB or cannot be
 * read.
 */
export async function readSchemaFile(cwd: string, schemaFile: string): Promise<string | null> {
  const root = await physicalRoot(cwd)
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

/**
 * Finds the database targets the person can pick. With `sandpiper.targets`, each configured
 * variable becomes a target. Otherwise every `<dbEnvVar>_<TARGET>_UNPOOLED` or
 * `<dbEnvVar>_<TARGET>` in the environment or the schema does, preferring the unpooled name, with
 * Staging first, then Production, then the rest by name. The environment wins over the schema. Each
 * target also carries its `extraEnvVars` as `<NAME>_<TARGET>`.
 *
 * Nothing is resolved here. An `op://` reference stays a reference, and a blank schema value is
 * read from env files only after the pick. `warnings` names each variable that was skipped and why.
 */
export function discoverTargets(input: {
  config: SandpiperConfig
  schemaText: string | null
  env: NodeJS.ProcessEnv
}): { targets: Target[]; warnings: string[] } {
  const schema = input.schemaText ? parseSchema(input.schemaText) : emptySchema()
  const warnings: string[] = []
  const specs = input.config.targets
  const targets = specs
    ? explicitTargets(input, schema, warnings, specs)
    : conventionTargets(input, schema, warnings)
  for (const target of targets) {
    target.extras = extrasFor(target.token, input, schema)
  }
  return { targets, warnings }
}

/**
 * Returns the refusal shown when no target is usable, worded for the default convention, a custom
 * `dbEnvVar` or `schemaFile`, or `sandpiper.targets`.
 */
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

/**
 * Warns when `dbEnvVar` is set in this shell, because varlock lets the shell value win over the
 * schema and a dev server would push schema changes to that database. Returns no warnings when it
 * is unset. Only an `op://` value is shown. A URL is never printed.
 */
export function shellOverrideWarnings(
  dbEnvVar: string,
  schemaFile: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const value = envValue(env, dbEnvVar)
  if (value === undefined) return []
  const shown = value.toLowerCase().startsWith('op://') ? sanitizeDisplay(value, 180) : undefined
  const where = shown ? ` (${shown})` : ''
  return [
    `${dbEnvVar} is set in this shell${where}. varlock lets it win over ${schemaFile}, so a dev server would push schema changes straight to that database.`,
    'Unset it unless you mean to develop against it.',
  ]
}

/**
 * Resolves the picked target's URL and its extra variables. Call it only after the person picks the
 * target. It never reads another target's secret. An `op://` reference is read with `op read`, a
 * literal is used as is, and a blank schema value is read from `.env`, `.env.local`, and the
 * current environment's `.env.<env>` and `.env.<env>.local` next to the schema, later files
 * winning.
 *
 * Throws an `EnvError` when the URL cannot be resolved. An extra variable that cannot be resolved
 * is skipped with a warning, and the project's own value is used. Never print `url` or `masked`.
 */
export async function resolveTarget(
  target: Target,
  schemaFile: string,
  cwd: string,
): Promise<{ url: string; masked: string; extras: Record<string, string>; warnings: string[] }> {
  const warnings: string[] = []
  const needsFile =
    target.value.kind === 'envfile' || target.extras.some((extra) => extra.value.kind === 'envfile')
  const files = needsFile ? await envFileContext(cwd, schemaFile) : null
  const url =
    target.value.kind === 'envfile'
      ? await requireFromEnvFiles(files as EnvFiles, target.key, schemaFile)
      : await resolveClassified(target.value, target.key)
  const extras: Record<string, string> = {}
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
    if (extra.value.kind === 'envfile') {
      const picked = await readFromEnvFiles(files as EnvFiles, extra.key)
      if (!picked) {
        warnings.push(
          `No ${extra.key} in ${schemaFile} or an env file; the project's own ${extra.name} will be used.`,
        )
        continue
      }
      const resolved = await materializeFileValue(picked.raw, extra.key)
      if (resolved === null) {
        warnings.push(
          `${extra.key} in ${picked.file} is not a URI or an op:// reference, so it was not set.`,
        )
        continue
      }
      extras[extra.name] = resolved
      continue
    }
    extras[extra.name] = await resolveClassified(extra.value, extra.key)
  }
  return { url, masked: maskUri(url), extras, warnings }
}

/**
 * Returns how the target menu shows a value: an `op://` reference as itself, a literal URI as
 * `(set)`, and a blank schema value as `(env file)`. It never returns the URL.
 */
export function shownSecret(value: Resolvable): string {
  if (value.kind === 'op') return value.ref
  if (value.kind === 'envfile') return '(env file)'
  return '(set)'
}

function explicitTargets(
  input: { env: NodeJS.ProcessEnv },
  schema: ParsedSchema,
  warnings: string[],
  specs: Record<string, TargetSpec>,
): Target[] {
  const targets: Target[] = []
  for (const [label, spec] of Object.entries(specs)) {
    const token = tokenFromLabel(label)
    const resolved = resolveKey(spec.key, input.env, schema, warnings)
    if (!resolved) {
      warnings.push(`${spec.key} (named in package.json but not usable)`)
      continue
    }
    if (!isResolvable(resolved.value)) continue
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
  value: Resolvable
  sensitive: boolean | null
  bare: boolean
} | null {
  if (unpooledKey) {
    const resolved = resolveKey(unpooledKey, env, schema, warnings)
    if (resolved && isResolvable(resolved.value)) {
      return { key: unpooledKey, value: resolved.value, sensitive: resolved.sensitive, bare: false }
    }
  }
  if (bareKey) {
    const resolved = resolveKey(bareKey, env, schema, warnings)
    if (resolved && isResolvable(resolved.value)) {
      return { key: bareKey, value: resolved.value, sensitive: resolved.sensitive, bare: true }
    }
  }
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
): { value: Classified; sensitive: boolean | null } | null {
  const item = schema.items.get(key)
  const sensitive = item ? itemIsSensitive(item, schema.defaultSensitive) : null
  const fromEnv = envValue(env, key)
  if (fromEnv !== undefined) {
    const classified = classifyValue(fromEnv)
    if (classified.kind === 'op' || classified.kind === 'literal') {
      return { value: classified, sensitive }
    }
    warnings.push(
      `${key} is set in the environment but is not a URI or an op:// reference, so it was skipped.`,
    )
    return { value: { kind: 'unsupported' }, sensitive }
  }
  if (!item) return null
  const classified = classifyValue(item.raw)
  // `KEY=` is how varlock says the value comes from an env file. Do not open
  // those files here: only the key the operator picks is read, and only then.
  if (classified.kind === 'empty') {
    return { value: { kind: 'envfile' }, sensitive }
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
    const classified = classifyValue(item.raw)
    if (classified.kind === 'empty') {
      return { name, key, value: { kind: 'envfile' }, missing: false }
    }
    return { name, key, value: classified, missing: false }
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

const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

type EnvFlag = { kind: 'var'; name: string } | { kind: 'literal'; name: string }

type EnvFiles = {
  projectRoot: string
  directory: string
  names: string[]
  lookedIn: string
}

function isResolvable(value: Classified): value is Resolvable {
  return value.kind === 'op' || value.kind === 'literal' || value.kind === 'envfile'
}

async function requireFromEnvFiles(
  files: EnvFiles,
  key: string,
  schemaFile: string,
): Promise<string> {
  const picked = await readFromEnvFiles(files, key)
  if (!picked) {
    throw new EnvError(
      `${key} is blank in ${schemaFile}. It is not set in the process environment or in ${files.lookedIn}.`,
      1,
    )
  }
  const resolved = await materializeFileValue(picked.raw, key)
  if (resolved === null) {
    throw new EnvError(`${key} in ${picked.file} is not a URI or an op:// reference.`, 1)
  }
  return resolved
}

async function materializeFileValue(raw: string, key: string): Promise<string | null> {
  if (!raw || raw.includes('\0') || /[\r\n]/.test(raw)) return null
  const classified = classifyValue(raw)
  if (classified.kind === 'literal') return classified.value
  if (classified.kind === 'op') return readOp(classified.ref, key)
  return null
}

// Files are checked by their realpath, so the root they must stay inside is
// too. Otherwise a project reached through a symlinked directory (macOS /tmp
// and /var) would seem to hold none of its own files. A root that cannot be
// resolved is kept as given, which is the lexical check this replaced.
async function physicalRoot(cwd: string): Promise<string> {
  const root = resolve(cwd)
  try {
    return await realpath(root)
  } catch {
    return root
  }
}

async function envFileContext(cwd: string, schemaFile: string): Promise<EnvFiles> {
  const projectRoot = await physicalRoot(cwd)
  const schemaPath = resolve(projectRoot, schemaFile)
  if (!isInside(projectRoot, schemaPath)) {
    throw new EnvError('The schema file must stay inside the project.', 1)
  }
  const directory = dirname(schemaPath)
  if (!isInside(projectRoot, directory)) {
    throw new EnvError('The schema file must stay inside the project.', 1)
  }
  const current = await currentEnvironment(projectRoot, directory, schemaPath)
  const names = ['.env', '.env.local']
  if (current) names.push(`.env.${current}`, `.env.${current}.local`)
  return { projectRoot, directory, names, lookedIn: lookedIn(names) }
}

async function readFromEnvFiles(
  files: EnvFiles,
  key: string,
): Promise<{ raw: string; file: string } | null> {
  const hits = await Promise.all(
    files.names.map(async (file) => ({
      file,
      raw: await readOneKey(files.projectRoot, files.directory, file, key),
    })),
  )
  let picked: { raw: string; file: string } | null = null
  for (const hit of hits) {
    // A blank, including "", does not replace a value from an earlier file.
    if (hit.raw === undefined || hit.raw.length === 0) continue
    picked = { raw: hit.raw, file: hit.file }
  }
  return picked
}

// Later files win. A blank assignment, including "" or '', does not override an earlier value.
// Only `key` is kept; every other assignment on a line is discarded.
async function readOneKey(
  projectRoot: string,
  directory: string,
  fileName: string,
  key: string,
): Promise<string | undefined> {
  if (!ENV_KEY.test(key)) throw new EnvError('The environment variable name is not usable.', 1)
  const absolute = resolve(directory, fileName)
  let real = absolute
  try {
    real = await realpath(absolute)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw new EnvError(`Could not read ${fileName}.`, 1)
  }
  if (!isInside(projectRoot, real)) {
    throw new EnvError(`${fileName} must stay inside the project.`, 1)
  }
  let info: { isFile: () => boolean; size: number }
  try {
    info = await stat(real)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw new EnvError(`Could not read ${fileName}.`, 1)
  }
  if (!info.isFile()) throw new EnvError(`${fileName} is not a file.`, 1)
  if (info.size > 1_000_000) throw new EnvError(`${fileName} is too large to read.`, 1)
  return readKeyFromStream(real, fileName, key)
}

async function readKeyFromStream(
  realPath: string,
  fileName: string,
  key: string,
): Promise<string | undefined> {
  const stream = createReadStream(realPath, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let found: string | undefined
  let failed: unknown
  let finished = false
  stream.on('error', (error: unknown) => {
    failed = error
  })
  try {
    for await (const line of lines) {
      const cleaned = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line
      const value = valueOnLine(cleaned, key)
      if (typeof value === 'string') found = value
    }
    finished = true
  } catch (error) {
    failed = error
  } finally {
    lines.close()
    stream.destroy()
  }
  if (!finished) {
    if (isMissing(failed)) return undefined
    throw new EnvError(`Could not read ${fileName}.`, 1)
  }
  return found
}

// Returns the value only when this line assigns `key`. A longer name that
// merely starts with `key` is ignored, and its value is not sliced off.
function valueOnLine(line: string, key: string): string | undefined {
  let trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return undefined
  if (trimmed.startsWith('export ')) trimmed = trimmed.slice('export '.length).trimStart()
  if (!trimmed.startsWith(key)) return undefined
  const boundary = trimmed.charAt(key.length)
  if (boundary !== '=' && boundary !== ' ' && boundary !== '\t') return undefined
  const after = trimmed.slice(key.length).trimStart()
  if (!after.startsWith('=')) return undefined
  const parsed = parseRhs(after.slice(1))
  if (!parsed) return undefined
  return parsed
}

function parseRhs(rhs: string): string | null {
  const trimmed = rhs.trim()
  if (!trimmed) return null
  const quote = trimmed.charAt(0)
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1)
    if (end === -1) {
      const rest = trimmed.slice(1).trim()
      return rest.length > 0 ? rest : null
    }
    const inner = trimmed.slice(1, end).trim()
    return inner.length > 0 ? inner : null
  }
  const commentAt = trimmed.search(/(?:^|\s)#/)
  const bare = (commentAt === -1 ? trimmed : trimmed.slice(0, commentAt)).trim()
  return bare.length > 0 ? bare : null
}

async function currentEnvironment(
  projectRoot: string,
  directory: string,
  schemaPath: string,
): Promise<string | null> {
  const text = await readProjectText(projectRoot, schemaPath, 'the schema file')
  if (!text) return null
  const flag = currentEnvDecorator(headerText(text))
  if (!flag) return null
  if (flag.kind === 'literal') return flag.name
  if (flag.name === 'VARLOCK_ENV') return tokenFromProcess('VARLOCK_ENV')
  const fromProcess = tokenFromProcess(flag.name)
  if (fromProcess) return fromProcess
  if (processHasValue(flag.name)) return null
  let resolved = plainEnvName(parseSchema(text).items.get(flag.name)?.raw ?? '')
  for (const fileName of ['.env', '.env.local']) {
    const raw = await readOneKey(projectRoot, directory, fileName, flag.name)
    if (raw === undefined) continue
    const token = plainEnvName(raw)
    if (token) resolved = token
  }
  return resolved
}

function currentEnvDecorator(header: string): EnvFlag | null {
  let found: EnvFlag | null = null
  for (const match of header.matchAll(/@currentEnv\s*=\s*(\$?)([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[2]
    if (!name || !ENV_NAME.test(name)) continue
    found = match[1] === '$' ? { kind: 'var', name } : { kind: 'literal', name }
  }
  return found
}

function headerText(text: string): string {
  const lines: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed && !trimmed.startsWith('#')) break
    lines.push(line)
  }
  return lines.join('\n')
}

function plainEnvName(raw: string): string | null {
  const parsed = parseRhs(raw)
  if (!parsed || !ENV_NAME.test(parsed)) return null
  return parsed
}

function tokenFromProcess(key: string): string | null {
  if (!processHasValue(key)) return null
  const value = envValue(process.env, key)
  if (!value || !ENV_NAME.test(value)) return null
  return value
}

function processHasValue(key: string): boolean {
  return envValue(process.env, key) !== undefined
}

async function readProjectText(
  projectRoot: string,
  absolute: string,
  label: string,
): Promise<string | null> {
  let real = absolute
  try {
    real = await realpath(absolute)
  } catch (error) {
    if (isMissing(error)) return null
    throw new EnvError(`Could not read ${label}.`, 1)
  }
  if (!isInside(projectRoot, real)) {
    throw new EnvError(`${label} must stay inside the project.`, 1)
  }
  let info: { isFile: () => boolean; size: number }
  try {
    info = await stat(real)
  } catch (error) {
    if (isMissing(error)) return null
    throw new EnvError(`Could not read ${label}.`, 1)
  }
  if (!info.isFile()) throw new EnvError(`${label} is not a file.`, 1)
  if (info.size > 1_000_000) throw new EnvError(`${label} is too large to read.`, 1)
  const text = await readFile(real, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function lookedIn(names: readonly string[]): string {
  if (names.length === 2) return `${names[0]} or ${names[1]}`
  const last = names[names.length - 1]
  return `${names.slice(0, -1).join(', ')}, or ${last}`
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
