import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { constants as osConstants } from 'node:os'

import type { ChildProcess } from 'node:child_process'

export type EnvironmentName = 'staging' | 'production'
export type DatabaseUrlName =
  | 'DATABASE_URL_STAGING_UNPOOLED'
  | 'DATABASE_URL_STAGING'
  | 'DATABASE_URL_PRODUCTION_UNPOOLED'
  | 'DATABASE_URL_PRODUCTION'

export type ResolvedEnvironment = {
  name: EnvironmentName
  url: string
  sourceName: DatabaseUrlName
  unpooled: boolean
}

export type ResolvedEnv = {
  environments: ResolvedEnvironment[]
  warnings: string[]
}

export class EnvError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode: number) {
    super(message)
    this.name = 'EnvError'
    this.exitCode = exitCode
  }
}

const DATABASE_URL_NAMES = [
  'DATABASE_URL_STAGING_UNPOOLED',
  'DATABASE_URL_STAGING',
  'DATABASE_URL_PRODUCTION_UNPOOLED',
  'DATABASE_URL_PRODUCTION',
] as const satisfies readonly DatabaseUrlName[]

const PAIRS = [
  {
    name: 'staging',
    unpooledName: 'DATABASE_URL_STAGING_UNPOOLED',
    bareName: 'DATABASE_URL_STAGING',
  },
  {
    name: 'production',
    unpooledName: 'DATABASE_URL_PRODUCTION_UNPOOLED',
    bareName: 'DATABASE_URL_PRODUCTION',
  },
] as const satisfies readonly {
  name: EnvironmentName
  unpooledName: DatabaseUrlName
  bareName: DatabaseUrlName
}[]

const MISSING_URL_MESSAGE =
  'No staging or production database URL is set. Set DATABASE_URL_STAGING_UNPOOLED or DATABASE_URL_STAGING, and/or DATABASE_URL_PRODUCTION_UNPOOLED or DATABASE_URL_PRODUCTION.'

// Bound the captured pipes. A resolved env document is small; anything larger is refused
// without being printed.
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

type ResolveInput = {
  cwd: string
  hasVarlock: boolean
  packageManager: PackageManager
  yarnMajor: 1 | 2 | null
  env: NodeJS.ProcessEnv
}

type UrlValues = Map<DatabaseUrlName, string>

type CapturedCommand = {
  status: number
  stdout: string
  stderr: string
}

export async function resolveEnvironments(input: ResolveInput): Promise<ResolvedEnv> {
  const envValues = readEnvValues(input.env)
  const values = input.hasVarlock ? overlay(await loadVarlockValues(input), envValues) : envValues
  const environments: ResolvedEnvironment[] = []
  const warnings: string[] = []

  for (const pair of PAIRS) {
    const unpooled = values.get(pair.unpooledName)
    if (unpooled !== undefined) {
      environments.push({
        name: pair.name,
        url: unpooled,
        sourceName: pair.unpooledName,
        unpooled: true,
      })
      continue
    }

    const bare = values.get(pair.bareName)
    if (bare === undefined) continue

    environments.push({
      name: pair.name,
      url: bare,
      sourceName: pair.bareName,
      unpooled: false,
    })
    warnings.push(
      `Using ${pair.bareName} without an unpooled URL. Migrations should use an unpooled connection.`,
    )
  }

  if (environments.length === 0) throw new EnvError(MISSING_URL_MESSAGE, 1)

  return { environments, warnings }
}

function readEnvValues(env: NodeJS.ProcessEnv): UrlValues {
  const values: UrlValues = new Map()
  for (const name of DATABASE_URL_NAMES) {
    if (!Object.hasOwn(env, name)) continue
    const value = usableString(env[name])
    if (value !== undefined) values.set(name, value)
  }
  return values
}

// A non-empty caller environment value wins for that name. Empty and whitespace-only values
// are unset, so they do not hide a varlock value. The URL text is kept; only surrounding
// whitespace is removed.
function overlay(varlockValues: UrlValues, envValues: UrlValues): UrlValues {
  const merged: UrlValues = new Map(varlockValues)
  for (const [name, value] of envValues) merged.set(name, value)
  return merged
}

function usableString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed
}

async function loadVarlockValues(input: ResolveInput): Promise<UrlValues> {
  const invocation = varlockInvocation(input.packageManager, input.yarnMajor)
  const result = await captureCommand(invocation.command, invocation.args, input.cwd, input.env)

  if (result.status !== 0) {
    // stdout is the JSON document and may contain URLs. Print only stderr, with URL-shaped
    // text removed, and keep the failure status varlock exited with.
    const stderr = stderrForDisplay(result.stderr)
    if (stderr.length > 0) console.error(stderr)
    throw new EnvError(`varlock load failed (exit ${result.status}).`, result.status)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stripBom(result.stdout))
  } catch {
    throw new EnvError('varlock load did not return JSON.', 1)
  }

  if (!isRecord(parsed)) throw new EnvError('varlock load did not return an environment map.', 1)

  const values: UrlValues = new Map()
  for (const name of DATABASE_URL_NAMES) {
    if (!Object.hasOwn(parsed, name)) continue
    const value = usableString(parsed[name])
    if (value !== undefined) values.set(name, value)
  }
  return values
}

// Installed binary, not a downloaded copy. `--agent` redacts values, so it is not passed.
// Yarn 1 has no `yarn exec`; it runs the binary through `yarn run`, which prints
// `$ <command>` on stdout. `--silent` hides that line so the captured JSON stays the
// child's stdout. Yarn 2+ uses `yarn exec` and does not echo.
function varlockInvocation(
  packageManager: PackageManager,
  yarnMajor: 1 | 2 | null,
): { command: string; args: string[] } {
  const loadArgs = ['varlock', 'load', '--format', 'json']
  switch (packageManager) {
    case 'pnpm':
      return { command: 'pnpm', args: ['exec', '--', ...loadArgs] }
    case 'npm':
      return { command: 'npm', args: ['exec', '--', ...loadArgs] }
    case 'bun':
      return { command: 'bunx', args: loadArgs }
    case 'yarn':
      if (yarnMajor === 1) return { command: 'yarn', args: ['--silent', 'run', ...loadArgs] }
      return { command: 'yarn', args: ['exec', '--', ...loadArgs] }
    default: {
      const unexpected: never = packageManager
      throw new EnvError(`Unsupported package manager: ${String(unexpected)}`, 1)
    }
  }
}

function captureCommand(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<CapturedCommand> {
  assertWorkingDirectory(cwd)

  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawnVarlock(command, args, cwd, env)
    } catch (error) {
      const message = error instanceof Error ? error.message : `Could not run ${command}.`
      reject(new EnvError(redactSecrets(message), 1))
      return
    }

    if (!child.stdout || !child.stderr) {
      child.kill('SIGKILL')
      reject(new EnvError('varlock load failed.', 1))
      return
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutLength = 0
    let stderrLength = 0
    let settled = false

    const fail = (error: EnvError) => {
      if (settled) return
      settled = true
      stdoutChunks.length = 0
      stderrChunks.length = 0
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.kill('SIGKILL')
      reject(error)
    }

    const take = (
      chunks: Buffer[],
      current: number,
      chunk: Buffer,
      stream: 'stdout' | 'stderr',
    ) => {
      const next = current + chunk.length
      if (next > MAX_OUTPUT_BYTES) {
        fail(new EnvError(`varlock load ${stream} was too large.`, 1))
        return current
      }
      chunks.push(chunk)
      return next
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutLength = take(stdoutChunks, stdoutLength, chunk, 'stdout')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return
      stderrLength = take(stderrChunks, stderrLength, chunk, 'stderr')
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      if (error.code === 'ENOENT') {
        reject(new EnvError(`${command} was not found on PATH.`, 1))
        return
      }
      const message = error.message || `Could not run ${command}.`
      reject(new EnvError(redactSecrets(message), 1))
    })

    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      resolve({
        status: exitStatus(code, signal),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

// Unix stays shell-less so arguments cannot be re-split. Windows package-manager shims are
// `.cmd` files, which Node only launches through a shell; every argument is quoted and the
// command is a fixed allowlist, never a URL or another caller-supplied string.
function spawnVarlock(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const childEnv = envForSpawn(env)
  if (process.platform === 'win32') {
    const commandLine = [quoteCmdArgument(command), ...args.map(quoteCmdArgument)].join(' ')
    return spawn(commandLine, {
      cwd,
      env: childEnv,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }

  return spawn(command, args, {
    cwd,
    env: childEnv,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

function quoteCmdArgument(arg: string): string {
  return `"${arg.replaceAll('"', '""')}"`
}

// Missing cwd and a missing binary both surface as spawn ENOENT. Check the directory first so
// the error names the real problem, without echoing the path.
function assertWorkingDirectory(cwd: string): void {
  try {
    if (!statSync(cwd).isDirectory()) {
      throw new EnvError('The working directory is not a directory.', 1)
    }
  } catch (error) {
    if (error instanceof EnvError) throw error
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code === 'ENOENT') throw new EnvError('The working directory does not exist.', 1)
    throw new EnvError('The working directory could not be read.', 1)
  }
}

function envForSpawn(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') copy[key] = value
  }
  return copy
}

function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  if (signal !== null) return 128 + osConstants.signals[signal]
  return 1
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripBom(text: string): string {
  if (text.charCodeAt(0) === 0xfeff) return text.slice(1)
  return text
}

const MAX_STDERR_CHARS = 8_000

function stderrForDisplay(text: string): string {
  const cleaned = sanitizeTerminal(redactSecrets(text)).trim()
  if (cleaned.length <= MAX_STDERR_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_STDERR_CHARS)}\n[varlock stderr truncated]`
}

function redactSecrets(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[redacted]')
    .replace(/[^\s:/]+:[^@\s/]+@[^\s/]+/g, '[redacted]')
    .replace(/(DATABASE_URL_(?:STAGING|PRODUCTION)(?:_UNPOOLED)?\s*=\s*)\S+/g, '$1[redacted]')
    .replace(
      /("DATABASE_URL_(?:STAGING|PRODUCTION)(?:_UNPOOLED)?"\s*:\s*")(?:[^"\\]|\\.)*(")/g,
      '$1[redacted]$2',
    )
}

function sanitizeTerminal(text: string): string {
  const parts: string[] = []
  let runStart = 0
  const flush = (end: number) => {
    if (end > runStart) parts.push(text.slice(runStart, end))
  }

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 27) {
      const skipped = skipEscapeSequence(text, index)
      if (skipped > index) {
        flush(index)
        runStart = skipped
        index = skipped - 1
        continue
      }
    }
    const keep = code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)
    if (!keep) {
      flush(index)
      runStart = index + 1
    }
  }

  flush(text.length)
  return parts.join('')
}

// ESC ] ... BEL / ST, and CSI (ESC [ ... final byte). Returns the index just after the
// sequence, or `start` when the bytes are not a sequence.
function skipEscapeSequence(text: string, start: number): number {
  if (text.charCodeAt(start) !== 27) return start
  const next = text.charCodeAt(start + 1)
  if (next === 93) {
    for (let index = start + 2; index < text.length; index += 1) {
      const code = text.charCodeAt(index)
      if (code === 7) return index + 1
      if (code === 27 && text.charCodeAt(index + 1) === 92) return index + 2
    }
    return text.length
  }
  if (next !== 91) return start

  for (let index = start + 2; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 64 && code <= 126) return index + 1
  }
  return text.length
}
