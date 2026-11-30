import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'

import { parseSandpiperConfig } from './config.ts'
import { ProjectError } from './errors.ts'

import type { SandpiperConfig } from './config.ts'

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'
export type YarnMajor = 1 | 2
export type ToolId = 'prisma' | 'drizzle' | 'payload' | 'supabase'

export type PayloadAdapter =
  | 'db-postgres'
  | 'db-vercel-postgres'
  | 'db-sqlite'
  | 'db-d1-sqlite'
  | 'db-mongodb'

export type DetectedProject = {
  cwd: string
  packageManager: PackageManager
  yarnMajor: YarnMajor | null
  packageManagerWarning: string | null
  script: { name: 'db:migrate' | 'migrate'; command: string } | null
  tools: ToolId[]
  prismaMajor: number | null
  hasVarlock: boolean
  varlockInstalled: boolean
  payloadScript: string | null
  payloadVercelPostgres: boolean
  supabasePackage: boolean
  supabaseConfig: boolean
  config: SandpiperConfig
  adapters: PayloadAdapter[]
  hasGenerateTypes: boolean
  hasGenerateImportmap: boolean
}

const PAYLOAD_ADAPTERS = [
  'db-postgres',
  'db-vercel-postgres',
  'db-sqlite',
  'db-d1-sqlite',
  'db-mongodb',
] as const satisfies readonly PayloadAdapter[]

const NPM_FALLBACK_WARNING = 'No packageManager field or lockfile found. Using npm.'

// Listed in the same order as the plan's tool table so callers can prompt with `tools` as-is.
const TOOL_IDS = ['prisma', 'drizzle', 'payload', 'supabase'] as const

type ResolvedPackageManager = {
  name: PackageManager
  yarnMajor: YarnMajor | null
  warning: string | null
}

/**
 * Reads the target project's package.json in `cwd` and detects what the flow needs: the package
 * manager (the `packageManager` field, then the lockfile, then npm with a warning), the
 * `db:migrate` or `migrate` script, the tools in a fixed order, the Prisma major, varlock, the
 * Payload adapters, and the `sandpiper` config. It reads `cwd` only and never walks to a parent.
 * Dependencies, devDependencies, and optionalDependencies count. peerDependencies do not.
 *
 * Throws a `ProjectError` before the first prompt when package.json is missing or invalid, the
 * package manager is not on PATH, a detected tool or varlock is not installed, or the config is
 * invalid.
 */
export async function loadProject(cwd: string): Promise<DetectedProject> {
  const root = resolve(cwd)
  const manifest = await readPackageJson(root)
  const packageManager = await resolvePackageManager(root, manifest.packageManager)
  await assertCommandOnPath(packageManager.name)

  const scripts = asRecord(manifest.scripts)
  const dependencyNames = declaredDependencyNames(manifest)
  const hasPrismaCli = dependencyNames.has('prisma')
  const hasPrismaClient = dependencyNames.has('@prisma/client')
  const hasDrizzleKit = dependencyNames.has('drizzle-kit')
  const hasDrizzleOrm = dependencyNames.has('drizzle-orm')
  const hasPayload = dependencyNames.has('payload')
  const supabasePackage = dependencyNames.has('supabase')
  const hasVarlock = dependencyNames.has('varlock')
  const supabaseConfig = await isFile(join(root, 'supabase', 'config.toml'))

  const detected = new Set<ToolId>()
  if (hasPrismaCli || hasPrismaClient) detected.add('prisma')
  if (hasDrizzleKit || hasDrizzleOrm) detected.add('drizzle')
  if (hasPayload) detected.add('payload')
  if (supabasePackage || supabaseConfig) detected.add('supabase')

  if (hasPrismaClient && !hasPrismaCli) {
    throw new ProjectError(
      'Prisma was detected from @prisma/client, but the prisma CLI is not installed.',
    )
  }
  if (hasDrizzleOrm && !hasDrizzleKit) {
    throw new ProjectError(
      'Drizzle was detected from drizzle-orm, but drizzle-kit is not installed.',
    )
  }

  const prismaMajor = hasPrismaCli ? await readPrismaMajor(root, packageManager.name) : null
  if (hasDrizzleKit) await assertPackageInstalled(root, 'drizzle-kit', packageManager.name)
  if (hasPayload) await assertPackageInstalled(root, 'payload', packageManager.name)
  if (supabasePackage) {
    await assertPackageInstalled(root, 'supabase', packageManager.name)
  } else if (supabaseConfig) {
    await assertCommandOnPath('supabase', 'Install the Supabase CLI, or add the supabase package.')
  }

  const varlockInstalled = hasVarlock ? await isVarlockInstalled(root) : false
  if (hasVarlock && !varlockInstalled) {
    throw notInstalled('varlock', packageManager.name, 'node_modules/.bin/varlock')
  }

  const tools = TOOL_IDS.filter((tool) => detected.has(tool))
  const adapters = PAYLOAD_ADAPTERS.filter((name) => dependencyNames.has(`@payloadcms/${name}`))

  return {
    cwd: root,
    packageManager: packageManager.name,
    yarnMajor: packageManager.yarnMajor,
    packageManagerWarning: packageManager.warning,
    script: selectMigrateScript(scripts),
    tools,
    prismaMajor,
    hasVarlock,
    varlockInstalled,
    payloadScript: readScript(scripts, 'payload'),
    payloadVercelPostgres: dependencyNames.has('@payloadcms/db-vercel-postgres'),
    supabasePackage,
    supabaseConfig,
    config: parseSandpiperConfig(manifest.sandpiper),
    adapters,
    hasGenerateTypes: readScript(scripts, 'generate:types') !== null,
    hasGenerateImportmap: readScript(scripts, 'generate:importmap') !== null,
  }
}

async function readPackageJson(root: string): Promise<Record<string, unknown>> {
  const path = join(root, 'package.json')
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (isMissing(error)) {
      throw new ProjectError('Current directory is not a Node.js project (no package.json).')
    }
    throw new ProjectError(`Could not read package.json (${nodeErrorCode(error)}).`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ProjectError(`Invalid package.json: ${errorDetail(error)}`)
  }
  if (!isRecord(parsed)) {
    throw new ProjectError('Invalid package.json: expected an object.')
  }
  return parsed
}

async function resolvePackageManager(
  root: string,
  field: unknown,
): Promise<ResolvedPackageManager> {
  const parsed = parsePackageManagerField(field)
  if (parsed.kind === 'unsupported') {
    throw new ProjectError(unsupportedPackageManagerMessage(parsed.name))
  }

  if (parsed.kind === 'supported') {
    return {
      name: parsed.name,
      yarnMajor: parsed.name === 'yarn' ? await resolveYarnMajor(root, parsed.version) : null,
      warning: null,
    }
  }

  const fromLockfile = await detectLockfile(root)
  if (fromLockfile) {
    return {
      name: fromLockfile,
      yarnMajor: fromLockfile === 'yarn' ? await resolveYarnMajor(root, null) : null,
      warning: null,
    }
  }

  return { name: 'npm', yarnMajor: null, warning: NPM_FALLBACK_WARNING }
}

type ParsedPackageManager =
  | { kind: 'absent' }
  | { kind: 'unsupported'; name: string }
  | { kind: 'supported'; name: PackageManager; version: string | null }

function parsePackageManagerField(field: unknown): ParsedPackageManager {
  if (typeof field !== 'string') return { kind: 'absent' }
  const spec = field.trim()
  if (spec === '') return { kind: 'absent' }

  // "<name>@<version>" or "<name>@<version>+<hash>". The name is never scoped.
  const at = spec.indexOf('@')
  const name = at === -1 ? spec : spec.slice(0, at)
  const versionAndHash = at === -1 ? '' : spec.slice(at + 1)
  const plus = versionAndHash.indexOf('+')
  const version = plus === -1 ? versionAndHash : versionAndHash.slice(0, plus)

  if (isPackageManager(name)) {
    return { kind: 'supported', name, version: version === '' ? null : version }
  }
  return { kind: 'unsupported', name }
}

function isPackageManager(name: string): name is PackageManager {
  return name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun'
}

function unsupportedPackageManagerMessage(name: string): string {
  const supported = 'Sandpiper supports npm, pnpm, yarn, and bun.'
  if (name.length === 0 || name.length > 64 || !/^[\w.-]+$/.test(name)) {
    return `Unsupported package manager in package.json. ${supported}`
  }
  return `Unsupported package manager "${name}". ${supported}`
}

async function resolveYarnMajor(root: string, version: string | null): Promise<YarnMajor> {
  const major = version === null ? null : leadingMajor(version)
  // A parsed major wins over .yarnrc.yml. Yarn 1 is classic; 2 and newer share one CLI.
  if (major !== null) return major >= 2 ? 2 : 1
  return (await isFile(join(root, '.yarnrc.yml'))) ? 2 : 1
}

async function detectLockfile(root: string): Promise<PackageManager | null> {
  if (await isFile(join(root, 'pnpm-lock.yaml'))) return 'pnpm'
  if ((await isFile(join(root, 'bun.lock'))) || (await isFile(join(root, 'bun.lockb')))) {
    return 'bun'
  }
  if (await isFile(join(root, 'yarn.lock'))) return 'yarn'
  if (await isFile(join(root, 'package-lock.json'))) return 'npm'
  return null
}

function selectMigrateScript(scripts: Record<string, unknown> | null): DetectedProject['script'] {
  const dbMigrate = readScript(scripts, 'db:migrate')
  if (dbMigrate !== null) return { name: 'db:migrate', command: dbMigrate }
  const migrate = readScript(scripts, 'migrate')
  if (migrate !== null) return { name: 'migrate', command: migrate }
  return null
}

function readScript(scripts: Record<string, unknown> | null, name: string): string | null {
  if (!scripts || !Object.hasOwn(scripts, name)) return null
  const value = scripts[name]
  if (typeof value !== 'string' || value.trim() === '') return null
  return value
}

function declaredDependencyNames(manifest: Record<string, unknown>): Set<string> {
  const names = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = manifest[field]
    if (!isRecord(deps)) continue
    for (const name of Object.keys(deps)) names.add(name)
  }
  return names
}

async function readPrismaMajor(root: string, packageManager: PackageManager): Promise<number> {
  const relativePath = 'node_modules/prisma/package.json'
  let text: string
  try {
    text = await readFile(join(root, 'node_modules', 'prisma', 'package.json'), 'utf8')
  } catch (error) {
    if (isMissing(error)) throw notInstalled('prisma', packageManager, relativePath)
    throw new ProjectError(`Could not read ${relativePath} (${nodeErrorCode(error)}).`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ProjectError(`Could not read the installed Prisma version (${errorDetail(error)}).`)
  }
  if (!isRecord(parsed) || typeof parsed.version !== 'string') {
    throw new ProjectError(
      'Could not read the installed Prisma version (node_modules/prisma/package.json has no version).',
    )
  }
  const major = leadingMajor(parsed.version)
  if (major === null) {
    throw new ProjectError(
      'Could not read the installed Prisma version (node_modules/prisma/package.json version is not usable).',
    )
  }
  return major
}

function leadingMajor(version: string): number | null {
  const match = /^v?(\d+)/.exec(version.trim())
  const digits = match?.[1]
  if (digits === undefined || digits.length > 6) return null
  return Number(digits)
}

async function assertPackageInstalled(
  root: string,
  packageName: string,
  packageManager: PackageManager,
): Promise<void> {
  const relativePath = `node_modules/${packageName}/package.json`
  if (!(await isFile(join(root, 'node_modules', packageName, 'package.json')))) {
    throw notInstalled(packageName, packageManager, relativePath)
  }
}

function notInstalled(
  packageName: string,
  packageManager: PackageManager,
  relativePath: string,
): ProjectError {
  return new ProjectError(
    `${packageName} is declared but not installed (${relativePath} is missing). Install dependencies with ${packageManager}.`,
  )
}

async function isVarlockInstalled(root: string): Promise<boolean> {
  const bin = join(root, 'node_modules', '.bin')
  if (await isFile(join(bin, 'varlock'))) return true
  return process.platform === 'win32' && (await isFile(join(bin, 'varlock.cmd')))
}

async function assertCommandOnPath(name: string, message?: string): Promise<void> {
  if (await commandOnPath(name)) return
  throw new ProjectError(message ?? `${name} was not found on PATH.`)
}

async function commandOnPath(name: string): Promise<boolean> {
  const pathValue = process.env.PATH
  if (pathValue === undefined || pathValue === '') return false

  const extensions = process.platform === 'win32' ? windowsPathExtensions() : ['']
  for (const entry of pathValue.split(delimiter)) {
    // An empty PATH component is the current directory, matching the platform lookup.
    const directory = entry === '' ? '.' : entry
    for (const extension of extensions) {
      const candidate = join(directory, extension === '' ? name : `${name}${extension}`)
      if (await isExecutable(candidate)) return true
    }
  }
  return false
}

function windowsPathExtensions(): string[] {
  const configured = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
  const extensions = configured
    .split(';')
    .map((extension) => extension.trim())
    .filter((extension) => extension.startsWith('.'))
  return ['', ...extensions]
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    if (process.platform !== 'win32') await access(filePath, constants.X_OK)
    return true
  } catch {
    // One unusable PATH entry is not a project error; keep searching.
    return false
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile()
  } catch (error) {
    if (isMissing(error)) return false
    throw new ProjectError(`Could not inspect the project (${nodeErrorCode(error)}).`)
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMissing(error: unknown): boolean {
  return isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code
}

function nodeErrorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string' && /^[A-Z0-9]+$/.test(error.code)) {
    return error.code
  }
  return 'unknown'
}

function errorDetail(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  // A parse error can quote the file. Strip controls so printing it cannot rewrite the terminal.
  let cleaned = ''
  for (const character of detail) {
    const code = character.codePointAt(0)
    cleaned += code === undefined || code < 32 || code === 127 ? ' ' : character
  }
  const trimmed = cleaned.trim()
  if (trimmed === '') return 'invalid JSON'
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}...` : trimmed
}
