import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import type { SpawnOptions, SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process'

export type SpawnCall = {
  file: string
  args: string[]
  cwd?: string
  env: NodeJS.ProcessEnv
  options: SpawnOptions
}

export type SpawnResult = {
  status?: number | null
  signal?: NodeJS.Signals | null
  stdout?: string | Buffer
  stderr?: string
  errorEvent?: Error
  spawnThrow?: unknown
  missingPipes?: boolean
  stdoutBytes?: number
  stdoutChunks?: ReadonlyArray<string | Buffer>
  /** Emit close after error so a second finish sees the command already settled. */
  followWithClose?: boolean
  /** Emit close before error so finish itself is entered twice. */
  closeFirst?: boolean
  /** Emit close with a null status and no signal. */
  nullStatus?: boolean
}

export type SyncCall = {
  file: string
  args: string[]
  cwd?: string
}

export type SyncResult = {
  status?: number | null
  stdout?: string | null
  stderr?: string | null
  error?: unknown
  signal?: NodeJS.Signals | null
  /** Replaces stdout when the child result is not a string. */
  stdoutValue?: unknown
  /** Replaces stderr when the child result is not a string. */
  stderrValue?: unknown
}

export type AskedPrompt = {
  type?: string
  message?: string
  default?: unknown
  choices?: Array<{ name?: string; value?: unknown }>
}

export type PromptAnswer = {
  value: string | boolean
  sideEffect?: () => void
}

type Registry = {
  spawnCalls: SpawnCall[]
  syncCalls: SyncCall[]
  asked: AskedPrompt[]
  answers: PromptAnswer[]
  spawnHandler?: (call: SpawnCall) => SpawnResult | undefined
  syncHandler?: (call: SyncCall) => SyncResult | undefined
  promptError?: unknown
}

const HOST = '__sandpiperTestState'

function registry(): Registry {
  const host = globalThis as unknown as Record<string, Registry | undefined>
  const existing = host[HOST]
  if (existing) return existing
  const created: Registry = { spawnCalls: [], syncCalls: [], asked: [], answers: [] }
  host[HOST] = created
  return created
}

export function resetStubs(): void {
  const state = registry()
  state.spawnCalls.length = 0
  state.syncCalls.length = 0
  state.asked.length = 0
  state.answers.length = 0
  state.spawnHandler = undefined
  state.syncHandler = undefined
  state.promptError = undefined
}

export function getSpawnCalls(): readonly SpawnCall[] {
  return registry().spawnCalls
}

export function getSyncCalls(): readonly SyncCall[] {
  return registry().syncCalls
}

export function getAsked(): readonly AskedPrompt[] {
  return registry().asked
}

export function setAnswers(next: readonly PromptAnswer[]): void {
  const state = registry()
  state.answers.length = 0
  state.answers.push(...next)
}

export function onSpawn(handler: (call: SpawnCall) => SpawnResult | undefined): void {
  registry().spawnHandler = handler
}

export function onSync(handler: (call: SyncCall) => SyncResult | undefined): void {
  registry().syncHandler = handler
}

export function failNextPrompt(error: unknown): void {
  registry().promptError = error
}

function normalizeSpawn(args: readonly unknown[]): {
  file: string
  argv: string[]
  options: SpawnOptions
} {
  const file = String(args[0] ?? '')
  if (Array.isArray(args[1])) {
    return {
      file,
      argv: args[1].map(String),
      options: (args[2] ?? {}) as SpawnOptions,
    }
  }
  return { file, argv: [], options: (args[1] ?? {}) as SpawnOptions }
}

export function handleSpawn(args: readonly unknown[]): EventEmitter {
  const { file, argv, options } = normalizeSpawn(args)
  const state = registry()
  const call: SpawnCall = {
    file,
    args: argv,
    cwd: options.cwd === undefined ? undefined : String(options.cwd),
    env: { ...options.env },
    options,
  }
  state.spawnCalls.push(call)
  const result = state.spawnHandler?.(call) ?? { status: 0, stdout: '' }
  if (result.spawnThrow) throw result.spawnThrow

  const child = new EventEmitter() as EventEmitter & {
    stdout?: PassThrough
    stderr?: PassThrough
    stdin?: PassThrough
    pid: number
    kill: () => boolean
  }
  if (!result.missingPipes) {
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
  }
  child.pid = 4242
  child.kill = () => true

  queueMicrotask(() => {
    const signal = result.signal ?? null
    const status = result.nullStatus ? null : (result.status ?? 0)
    const emitClose = () => {
      child.emit('close', signal ? null : status, signal)
    }
    if (result.errorEvent && result.closeFirst) {
      emitClose()
      child.emit('error', result.errorEvent)
      return
    }
    if (result.errorEvent) {
      child.emit('error', result.errorEvent)
      if (result.followWithClose) emitClose()
      return
    }
    if (child.stdout && result.stdoutChunks) {
      for (const chunk of result.stdoutChunks) child.stdout.write(chunk)
    } else if (child.stdout && result.stdoutBytes) {
      child.stdout.write(Buffer.alloc(result.stdoutBytes, 0x61))
    } else if (child.stdout && result.stdout) {
      child.stdout.write(result.stdout)
    }
    if (child.stderr && result.stderr) child.stderr.write(result.stderr)
    emitClose()
  })
  return child
}

type SpawnSyncFn = (
  file: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => SpawnSyncReturns<string | Buffer>

export function handleSpawnSync(
  actual: SpawnSyncFn,
  args: readonly unknown[],
): SpawnSyncReturns<string> {
  const file = String(args[0] ?? '')
  const argv = Array.isArray(args[1]) ? args[1].map(String) : []
  const options = (args[2] ?? {}) as SpawnSyncOptions
  const state = registry()
  const call = {
    file,
    args: argv,
    cwd: options.cwd === undefined ? undefined : String(options.cwd),
  }
  state.syncCalls.push(call)
  const injected = state.syncHandler?.(call)
  if (file === 'git' && injected === undefined) {
    return actual(file, argv, options) as SpawnSyncReturns<string>
  }

  const result = injected ?? {
    status: 0,
    stdout: '',
    stderr: '',
  }
  const stdout =
    result.stdoutValue !== undefined
      ? result.stdoutValue
      : result.stdout === undefined
        ? ''
        : result.stdout
  const stderr =
    result.stderrValue !== undefined
      ? result.stderrValue
      : result.stderr === undefined
        ? ''
        : result.stderr
  return {
    pid: 1,
    output: [null, stdout, stderr],
    stdout,
    stderr,
    status: result.error ? null : result.status === undefined ? 0 : result.status,
    signal: result.signal ?? null,
    error: result.error,
  } as SpawnSyncReturns<string>
}

type PromptQuestion = {
  type?: string
  message?: string
  default?: unknown
  choices?: Array<{ name?: string; value?: unknown }>
}

export async function handlePrompt(questions: unknown): Promise<{ value: string | boolean }> {
  const state = registry()
  if (state.promptError !== undefined) {
    const error = state.promptError
    state.promptError = undefined
    throw error
  }
  const list = Array.isArray(questions) ? questions : [questions]
  const question = list[0] as PromptQuestion | undefined
  state.asked.push({
    type: question?.type,
    message: question?.message,
    default: question?.default,
    choices: question?.choices?.map((choice) => ({ name: choice.name, value: choice.value })),
  })
  const answer = state.answers.shift()
  if (!answer) {
    const seen = state.asked.map((prompt) => prompt.message).join(' | ')
    throw new Error(`Unexpected prompt: ${question?.message ?? '(none)'}\nAsked: ${seen}`)
  }
  answer.sideEffect?.()
  return { value: answer.value }
}
