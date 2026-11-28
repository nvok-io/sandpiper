import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import ora from 'ora'

import type { StdioOptions } from 'node:child_process'

const SECRET_ENV_KEYS = [
  'DATABASE_URL',
  'DATABASE_URI',
  'POSTGRES_URL',
  'DATABASE_URL_STAGING_UNPOOLED',
  'DATABASE_URL_STAGING',
  'DATABASE_URL_PRODUCTION_UNPOOLED',
  'DATABASE_URL_PRODUCTION',
] as const

const DATABASE_URL_REFERENCE = '%DATABASE_URL%'

export function executeCommand(input: {
  cwd: string
  argv: string[]
  env: NodeJS.ProcessEnv
  successLine?: string
  announceSuccess?: boolean
}): Promise<number> {
  const secrets = collectSecrets(input.env, input.argv)

  // Do not print the command. Runners that echo the script body are given their silent
  // flag in command.ts. The child still inherits stdout and stderr.

  if (input.argv.length === 0 || !input.argv[0]) {
    ora().fail('No command to run.')
    return Promise.resolve(1)
  }

  if (process.platform === 'win32') {
    const blocked = windowsBlockReason(input.argv, readDatabaseUrl(input.env))
    if (blocked) {
      ora().fail(redact(blocked, secrets))
      return Promise.resolve(1)
    }
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (code: number) => {
      if (settled) return
      settled = true
      resolve(code)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawnCommand(input.argv, input.cwd, { ...input.env })
    } catch (error) {
      ora().fail(redact(error instanceof Error ? error.message : String(error), secrets))
      finish(1)
      return
    }

    child.on('error', (error: Error) => {
      ora().fail(redact(error.message, secrets))
      finish(1)
    })

    child.on('close', (code, signal) => {
      if (settled) return
      if (signal) {
        const status = exitCodeForSignal(signal)
        ora().fail(`Command failed (exit ${status}).`)
        finish(status)
        return
      }
      if (code === 0) {
        if (input.announceSuccess !== false && input.successLine) {
          ora().succeed(redact(input.successLine, secrets))
        }
        finish(0)
        return
      }
      const status = code ?? 1
      ora().fail(`Command failed (exit ${status}).`)
      finish(status)
    })
  })
}

const MAX_COLLECTED_BYTES = 2 * 1024 * 1024

export function streamCommand(input: {
  cwd: string
  argv: string[]
  env: NodeJS.ProcessEnv
  echo?: boolean
}): Promise<{ status: number; output: string; truncated: boolean }> {
  const secrets = collectSecrets(input.env, input.argv)
  const echo = input.echo !== false

  if (input.argv.length === 0 || !input.argv[0]) {
    return Promise.resolve({ status: 1, output: 'No command to run.', truncated: false })
  }
  if (process.platform === 'win32') {
    const blocked = windowsBlockReason(input.argv, readDatabaseUrl(input.env))
    if (blocked) {
      return Promise.resolve({ status: 1, output: redact(blocked, secrets), truncated: false })
    }
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (status: number, output: string, truncated: boolean) => {
      if (settled) return
      settled = true
      resolve({ status, output, truncated })
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawnCommand(input.argv, input.cwd, { ...input.env }, 'pipe')
    } catch (error) {
      finish(1, redact(error instanceof Error ? error.message : String(error), secrets), false)
      return
    }

    const stdout = child.stdout
    const stderr = child.stderr
    if (!stdout || !stderr) {
      child.kill('SIGKILL')
      finish(1, 'Could not read the command output.', false)
      return
    }

    // Parsers read stdout only. Stderr is echoed for the operator and is not
    // mixed in, so a warning cannot split a pending-migration list.
    const chunks: Buffer[] = []
    let total = 0
    let truncated = false
    stdout.on('data', (chunk: Buffer) => {
      if (echo) process.stdout.write(chunk)
      if (truncated) return
      if (total + chunk.length > MAX_COLLECTED_BYTES) {
        truncated = true
        return
      }
      chunks.push(chunk)
      total += chunk.length
    })
    stderr.on('data', (chunk: Buffer) => {
      if (echo) process.stderr.write(chunk)
    })

    child.on('error', (error: Error) => {
      finish(1, redact(error.message, secrets), truncated)
    })
    child.on('close', (code, signal) => {
      const output = Buffer.concat(chunks).toString('utf8')
      if (signal) {
        finish(exitCodeForSignal(signal), output, truncated)
        return
      }
      finish(code ?? 1, output, truncated)
    })
  })
}

function spawnCommand(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  mode: 'inherit' | 'pipe' = 'inherit',
): ReturnType<typeof spawn> {
  const file = argv[0]!

  // Package-manager shims on Windows are `.cmd` files, which CreateProcess will not run.
  // Quote every argument ourselves and pass one command string so Node does not concatenate
  // raw arguments (DEP0190). Unix stays a direct spawn: the URL is one argv element and is
  // never interpreted by a shell.
  const stdio: StdioOptions = mode === 'pipe' ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  if (process.platform === 'win32') {
    const command = windowsCommandLine(argv, readDatabaseUrl(env))
    return spawn(command, {
      cwd,
      env: childEnv(env),
      stdio,
      shell: true,
      windowsHide: true,
    })
  }

  return spawn(file, argv.slice(1), {
    cwd,
    env: childEnv(env),
    stdio,
    shell: false,
  })
}

// `__VARLOCK_ENV` is varlock's cached graph. Payload's loadEnv treats an empty
// file list from that cache as "keep looking" and calls loadEnvConfig on a parent
// directory, which throws "root directory changed". The child loads varlock itself.
const CACHED_VARLOCK_ENV = '__VARLOCK_ENV'

function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!Object.hasOwn(env, CACHED_VARLOCK_ENV)) return env
  const next = { ...env }
  delete next[CACHED_VARLOCK_ENV]
  return next
}

function readDatabaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.DATABASE_URL
  if (typeof value !== 'string' || value.length === 0) return undefined
  return value
}

function windowsBlockReason(
  argv: readonly string[],
  databaseUrl: string | undefined,
): string | null {
  const urlIsInArgv = databaseUrl !== undefined && argv.some((arg) => arg.includes(databaseUrl))
  if (urlIsInArgv && databaseUrl !== undefined && hasCmdBreakout(databaseUrl)) {
    return 'The database URL contains characters that cannot be passed safely on Windows.'
  }
  if (argv.some((arg) => hasCmdBreakout(arg))) {
    return 'Command arguments contain characters that cannot be passed safely on Windows.'
  }
  return null
}

function hasCmdBreakout(value: string): boolean {
  return value.includes('"') || value.includes('\r') || value.includes('\n') || value.includes('\0')
}

function windowsCommandLine(argv: readonly string[], databaseUrl: string | undefined): string {
  return argv.map((arg) => quoteCmdArg(preferDatabaseUrl(arg, databaseUrl))).join(' ')
}

// cmd.exe expands `%DATABASE_URL%` before it parses metacharacters. Referencing the env var
// keeps `&` and similar characters inside the quotes instead of placing the raw URL on the
// command line. The value still reaches the tool as the flag argument.
function preferDatabaseUrl(arg: string, databaseUrl: string | undefined): string {
  if (!databaseUrl || hasCmdBreakout(databaseUrl)) return arg
  if (arg === databaseUrl) return DATABASE_URL_REFERENCE
  const suffix = `=${databaseUrl}`
  if (arg.endsWith(suffix)) return `${arg.slice(0, -databaseUrl.length)}${DATABASE_URL_REFERENCE}`
  return arg
}

function quoteCmdArg(arg: string): string {
  const sentinel = '\u0000'
  const hidden = arg.replaceAll(DATABASE_URL_REFERENCE, sentinel)
  const escaped = hidden.replaceAll('"', '""').replaceAll('%', '"^%"')
  return `"${escaped.replaceAll(sentinel, DATABASE_URL_REFERENCE)}"`
}

function exitCodeForSignal(signal: NodeJS.Signals): number {
  const numeric = constants.signals[signal]
  if (typeof numeric !== 'number') return 1
  return 128 + numeric
}

function collectSecrets(env: NodeJS.ProcessEnv, argv: readonly string[]): string[] {
  const secrets: string[] = []
  for (const key of SECRET_ENV_KEYS) {
    const value = env[key]
    if (typeof value === 'string') pushSecret(secrets, value, true)
  }
  for (const value of Object.values(env)) {
    if (typeof value === 'string' && value.includes('://')) pushSecret(secrets, value, false)
  }
  for (const arg of argv) {
    if (arg.includes('://')) pushSecret(secrets, arg, false)
    const equals = arg.indexOf('=')
    if (equals !== -1) pushSecret(secrets, arg.slice(equals + 1), false)
  }
  secrets.sort((left, right) => right.length - left.length)
  return secrets
}

function pushSecret(secrets: string[], value: string, trustedKey: boolean): void {
  if (value.length < 8) return
  if (!trustedKey && !value.includes('://')) return
  if (!secrets.includes(value)) secrets.push(value)
}

function redact(text: string, secrets: readonly string[]): string {
  let redacted = text
  for (const secret of secrets) {
    redacted = redacted.replaceAll(secret, '[redacted]')
  }
  return redacted
}
