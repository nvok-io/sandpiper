import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, vi } from 'vitest'

import { stripAnsi } from '../../src/mask.ts'
import { run } from '../../src/run.ts'
import {
  failNextPrompt,
  getAsked,
  getSpawnCalls,
  getSyncCalls,
  onSpawn,
  onSync,
  resetStubs,
  setAnswers,
} from './state.ts'

import type { PromptAnswer, SpawnCall, SpawnResult, SyncCall, SyncResult } from './state.ts'

export const SECRET_URL = 'postgresql://user:secret@db.example/app'
export const MASKED_URL = 'postgresql://db.example/app'
export const OP_REF = 'op://vault/item/password'

const LEAKY = [
  'DATABASE_URL',
  'DATABASE_URI',
  'POSTGRES_URL',
  'DATABASE_URL_STAGING',
  'DATABASE_URL_STAGING_UNPOOLED',
  'DATABASE_URL_PRODUCTION',
  'DATABASE_URL_PRODUCTION_UNPOOLED',
  'VARLOCK_ENV',
  'APP_ENV',
]

const dirs: string[] = []

export type Captured = {
  raw: string
  text: string
  exitCode: number | undefined
}

export function pick(value: string): PromptAnswer {
  return { value }
}

export function typed(value: string, sideEffect?: () => void): PromptAnswer {
  return { value, sideEffect }
}

export const yes: PromptAnswer = { value: true }
export const no: PromptAnswer = { value: false }

export async function tempDir(prefix = 'sandpiper-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

export async function writeProject(root: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const path = join(root, relativePath)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }
}

export type ProjectOptions = {
  name?: string
  packageManager?: string | null
  scripts?: Record<string, unknown>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  sandpiper?: unknown
  installed?: Record<string, string | null>
  bins?: string[]
  files?: Record<string, string>
  lockfile?: 'pnpm' | 'bun' | 'bunb' | 'yarn' | 'npm'
  rawPackageJson?: string
}

export function projectFiles(options: ProjectOptions = {}): Record<string, string> {
  const manifest: Record<string, unknown> = { name: options.name ?? 'fixture' }
  if (options.packageManager !== null) {
    manifest.packageManager = options.packageManager ?? 'pnpm@12.23.0'
  }
  if (options.scripts) manifest.scripts = options.scripts
  if (options.dependencies) manifest.dependencies = options.dependencies
  if (options.devDependencies) manifest.devDependencies = options.devDependencies
  if (options.optionalDependencies) manifest.optionalDependencies = options.optionalDependencies
  if (options.peerDependencies) manifest.peerDependencies = options.peerDependencies
  if (options.sandpiper !== undefined) manifest.sandpiper = options.sandpiper

  const files: Record<string, string> = {
    ...(options.rawPackageJson === undefined
      ? { 'package.json': `${JSON.stringify(manifest, null, 2)}\n` }
      : { 'package.json': options.rawPackageJson }),
    ...options.files,
  }
  if (options.lockfile === 'pnpm') files['pnpm-lock.yaml'] = 'lockfileVersion: 9\n'
  if (options.lockfile === 'bun') files['bun.lock'] = '{}\n'
  if (options.lockfile === 'bunb') files['bun.lockb'] = 'binary\n'
  if (options.lockfile === 'yarn') files['yarn.lock'] = '# yarn lockfile v1\n'
  if (options.lockfile === 'npm') files['package-lock.json'] = '{}\n'
  for (const [name, body] of Object.entries(options.installed ?? {})) {
    files[`node_modules/${name}/package.json`] =
      body ?? `${JSON.stringify({ name: name.split('/').pop(), version: '1.0.0' })}\n`
  }
  for (const name of options.bins ?? []) {
    files[`node_modules/.bin/${name}`] = '#!/bin/sh\nexit 0\n'
  }
  return files
}

export async function makeProject(options: ProjectOptions = {}): Promise<string> {
  const cwd = await tempDir()
  await writeProject(cwd, projectFiles(options))
  return cwd
}

export function git(cwd: string, args: readonly string[]): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const stderr =
      typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''
    throw new Error(`git ${args.join(' ')} failed\n${stderr}`, { cause: error })
  }
}

export async function makeGitProject(
  options: ProjectOptions & { branch?: string; staging?: boolean } = {},
): Promise<{ cwd: string; origin: string }> {
  const origin = await tempDir('sandpiper-origin-')
  const cwd = await tempDir('sandpiper-repo-')
  git(origin, ['init', '--bare', '-b', 'main'])
  git(cwd, ['init', '-b', 'main'])
  git(cwd, ['config', 'user.email', 'dev@example.com'])
  git(cwd, ['config', 'user.name', 'Dev'])
  git(cwd, ['config', 'commit.gpgsign', 'false'])
  await writeProject(cwd, { 'README.md': 'repo\n' })
  git(cwd, ['add', 'README.md'])
  git(cwd, ['commit', '-m', 'init'])
  git(cwd, ['remote', 'add', 'origin', origin])
  git(cwd, ['push', '-u', 'origin', 'main'])
  if (options.staging !== false) {
    git(cwd, ['checkout', '-b', 'staging'])
    git(cwd, ['push', '-u', 'origin', 'staging'])
  }
  git(cwd, ['checkout', '-b', options.branch ?? 'feature'])
  await writeProject(cwd, projectFiles(options))
  git(cwd, ['add', '-A'])
  git(cwd, ['commit', '-m', 'project'])
  return { cwd, origin }
}

export async function commitFile(
  cwd: string,
  path: string,
  content: string,
  message = 'add file',
): Promise<void> {
  await writeProject(cwd, { [path]: content })
  git(cwd, ['add', '--', path])
  git(cwd, ['commit', '-m', message])
}

export function trackFeature(cwd: string): void {
  git(cwd, ['push', '-u', 'origin', 'HEAD'])
}

export async function capture(fn: () => Promise<unknown>): Promise<Captured> {
  const chunks: string[] = []
  const push = (chunk: unknown): boolean => {
    if (typeof chunk === 'string') chunks.push(chunk)
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk.toString('utf8'))
    else chunks.push(String(chunk))
    return true
  }
  const stdoutWrite = process.stdout.write
  const stderrWrite = process.stderr.write
  process.stdout.write = push as typeof process.stdout.write
  process.stderr.write = push as typeof process.stderr.write
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    chunks.push(`${args.map(String).join(' ')}\n`)
  })
  const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    chunks.push(`${args.map(String).join(' ')}\n`)
  })
  const info = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
    chunks.push(`${args.map(String).join(' ')}\n`)
  })
  const previous = process.exitCode
  process.exitCode = undefined
  try {
    await fn()
  } finally {
    process.stdout.write = stdoutWrite
    process.stderr.write = stderrWrite
    log.mockRestore()
    error.mockRestore()
    info.mockRestore()
  }
  const raw = chunks.join('')
  const exitCode = process.exitCode
  process.exitCode = previous
  return { raw, text: stripAnsi(raw), exitCode }
}

export async function withCwd<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.cwd()
  process.chdir(cwd)
  try {
    return await fn()
  } finally {
    process.chdir(previous)
  }
}

export async function withEnv(
  env: Record<string, string | undefined>,
  fn: () => Promise<Captured>,
): Promise<Captured> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export function setTty(flags: { stdin?: boolean; stdout?: boolean }): () => void {
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  const stdout = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: flags.stdin })
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: flags.stdout })
  return () => {
    restoreDescriptor(process.stdin, 'isTTY', stdin)
    restoreDescriptor(process.stdout, 'isTTY', stdout)
  }
}

function restoreDescriptor(
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) Object.defineProperty(target, key, descriptor)
  else Reflect.deleteProperty(target, key)
}

export function setPlatform(platform: NodeJS.Platform): () => void {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { configurable: true, value: platform })
  return () => {
    if (previous) Object.defineProperty(process, 'platform', previous)
  }
}

export async function prependPath(names: readonly string[]): Promise<() => void> {
  const dir = await tempDir('sandpiper-path-')
  for (const name of names) {
    await writeFile(join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  }
  const previous = process.env.PATH
  process.env.PATH = previous ? `${dir}:${previous}` : dir
  return () => {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  }
}

export async function withPath(path: string | undefined, fn: () => Promise<void>): Promise<void> {
  const previous = process.env.PATH
  if (path === undefined) delete process.env.PATH
  else process.env.PATH = path
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  }
}

export function expectExit(result: Captured, code: number): void {
  expect(result.exitCode ?? 0).toBe(code)
}

export function expectNoSecretUrl(text: string): void {
  expect(text).not.toContain(SECRET_URL)
  expect(text).not.toContain('user:secret')
}

function expectCommandHidden(text: string): void {
  expect(text).not.toContain('pnpm exec')
  expect(text).not.toContain('npm exec')
  expect(text).not.toContain('yarn --silent')
  expect(text).not.toContain('bunx ')
  expect(text).not.toContain('--db ')
  expect(text).not.toContain('--remote=')
  expect(text).not.toContain('drizzle-kit')
}

export async function runIn(
  cwd: string,
  options: {
    tty?: boolean | { stdin?: boolean; stdout?: boolean }
    env?: Record<string, string | undefined>
    answers?: readonly PromptAnswer[]
    spawn?: (call: SpawnCall) => SpawnResult | undefined
    sync?: (call: SyncCall) => SyncResult | undefined
    promptError?: unknown
    allowCommandText?: boolean
  } = {},
): Promise<Captured> {
  resetStubs()
  if (options.answers) setAnswers(options.answers)
  if (options.promptError !== undefined) failNextPrompt(options.promptError)
  if (options.spawn) onSpawn(options.spawn)
  if (options.sync) onSync(options.sync)
  const tty = options.tty ?? true
  const flags =
    typeof tty === 'boolean'
      ? { stdin: tty, stdout: tty }
      : { stdin: tty.stdin, stdout: tty.stdout }
  const restoreTty = setTty(flags)
  const env: Record<string, string | undefined> = {}
  for (const key of LEAKY) env[key] = undefined
  Object.assign(env, options.env)
  try {
    const captured = await withEnv(env, () => withCwd(cwd, () => capture(() => run())))
    expectNoSecretUrl(captured.text)
    if (!options.allowCommandText) expectCommandHidden(captured.text)
    return captured
  } finally {
    restoreTty()
  }
}

export function askedMessages(): string[] {
  return getAsked().map((prompt) => prompt.message ?? '')
}

export function spawnCommands(): string[] {
  return getSpawnCalls().map((call) => [call.file, ...call.args].join(' '))
}

export function gitCommands(): string[][] {
  return getSyncCalls()
    .filter((call) => call.file === 'git')
    .map((call) => call.args)
}

export function syncFiles(): string[] {
  return getSyncCalls().map((call) => call.file)
}

afterEach(async () => {
  resetStubs()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})
