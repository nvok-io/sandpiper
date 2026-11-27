import { spawnSync } from 'node:child_process'

import { isSafeBranch, isSafeRemote } from './config.ts'
import { sanitizeDisplay } from './mask.ts'

export type GitResult = {
  status: number
  stdout: string
  stderr: string
  error?: string
}

export function runGit(cwd: string, args: readonly string[], timeout = 30_000): GitResult {
  let result: ReturnType<typeof spawnSync>
  try {
    result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  } catch {
    return { status: 1, stdout: '', stderr: '', error: 'Could not run git.' }
  }
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT')
      return { status: 1, stdout: '', stderr: '', error: 'git was not found on PATH.' }
    if (code === 'ETIMEDOUT') return { status: 1, stdout: '', stderr: '', error: 'git timed out.' }
    return { status: 1, stdout: '', stderr: '', error: 'Could not run git.' }
  }
  return {
    status: result.status ?? 1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  }
}

export function gitInherit(cwd: string, args: readonly string[]): number {
  const result = spawnSync('git', args, { cwd, stdio: 'inherit', env: process.env })
  if (result.error) return 1
  return result.status ?? 1
}

export function currentBranch(cwd: string): string | null {
  const result = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (result.status !== 0) return null
  const name = result.stdout.trim()
  if (!name || !isSafeBranch(name)) return null
  return name
}

export function fetchBaseBranch(
  cwd: string,
  remote: string,
  baseBranch: string | null,
): { ok: true; branch: string } | { ok: false; message: string } {
  if (!isSafeRemote(remote))
    return { ok: false, message: 'The configured git remote is not usable.' }
  if (baseBranch) {
    if (!isSafeBranch(baseBranch))
      return { ok: false, message: 'The configured base branch is not usable.' }
    const fetched = runGit(cwd, ['fetch', '--quiet', remote, baseBranch], 120_000)
    if (fetched.error || fetched.status !== 0) {
      return { ok: false, message: `Could not fetch ${remote}/${baseBranch}.` }
    }
    return { ok: true, branch: baseBranch }
  }

  const staging = runGit(cwd, ['fetch', '--quiet', remote, 'staging'], 120_000)
  if (!staging.error && staging.status === 0) return { ok: true, branch: 'staging' }

  const head = runGit(cwd, ['ls-remote', '--symref', remote, 'HEAD'], 120_000)
  if (head.error || head.status !== 0) {
    return { ok: false, message: `Could not fetch the base branch from ${remote}.` }
  }
  const fallback = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(head.stdout)?.[1]
  if (!fallback || !isSafeBranch(fallback)) {
    return { ok: false, message: `Could not read the default branch on ${remote}.` }
  }
  const fetched = runGit(cwd, ['fetch', '--quiet', remote, fallback], 120_000)
  if (fetched.error || fetched.status !== 0) {
    return { ok: false, message: `Could not fetch ${remote}/${fallback}.` }
  }
  return { ok: true, branch: fallback }
}

export function commitsBehind(cwd: string, remote: string, branch: string): number | null {
  if (!isSafeRemote(remote) || !isSafeBranch(branch)) return null
  const result = runGit(cwd, ['rev-list', '--count', `HEAD..${remote}/${branch}`])
  if (result.status !== 0) return null
  const count = Number(result.stdout.trim())
  if (!Number.isInteger(count) || count < 0) return null
  return count
}

export function migrationsDirty(cwd: string, dir: string): { dirty: boolean } | { error: string } {
  const result = runGit(cwd, ['status', '--porcelain', '--', dir])
  if (result.error) return { error: result.error }
  if (result.status !== 0) {
    return { error: 'Could not check whether the migrations folder has uncommitted changes.' }
  }
  return { dirty: result.stdout.trim().length > 0 }
}

// A non-zero status usually means the branch has no upstream. The apply continues either way.
export function unpushedState(cwd: string, dir: string): 'unpushed' | 'no-upstream' | 'clean' {
  const result = runGit(cwd, ['log', '--oneline', '@{u}..HEAD', '--', dir])
  if (result.status !== 0) return 'no-upstream'
  if (result.stdout.trim()) return 'unpushed'
  return 'clean'
}

export function stagedFiles(cwd: string): string[] | { error: string } {
  const result = runGit(cwd, ['diff', '--cached', '--name-only'])
  if (result.error) return { error: result.error }
  if (result.status !== 0) return { error: 'Could not read the git index.' }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

export function worktreeStatus(cwd: string): string[] | { error: string } {
  const result = runGit(cwd, ['status', '--porcelain'])
  if (result.error) return { error: result.error }
  if (result.status !== 0) return { error: 'Could not read git status.' }
  return result.stdout.split('\n').filter((line) => line.length > 0)
}

export function addedFiles(cwd: string, fromSha: string, dir: string): string[] | null {
  if (!/^[0-9a-f]{40}$/i.test(fromSha)) return null
  const result = runGit(cwd, ['diff', '--name-only', '--diff-filter=A', fromSha, 'HEAD', '--', dir])
  if (result.status !== 0) return null
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

export function mergeBase(cwd: string, remote: string, branch: string): string | null {
  if (!isSafeRemote(remote) || !isSafeBranch(branch)) return null
  const result = runGit(cwd, ['merge-base', 'HEAD', `${remote}/${branch}`])
  if (result.status !== 0) return null
  const sha = result.stdout.trim()
  if (!/^[0-9a-f]{40}$/i.test(sha)) return null
  return sha
}

export function hasCommit(cwd: string, rev: string): boolean {
  if (!isSafeRevision(rev)) return false
  const result = runGit(cwd, ['cat-file', '-e', `${rev}^{commit}`])
  return result.status === 0
}

export function commitHasPath(cwd: string, rev: string, file: string): boolean {
  if (!isSafeRevision(rev)) return false
  if (file.startsWith('-') || file.includes('\0') || file.includes('..')) return false
  const result = runGit(cwd, ['cat-file', '-e', `${rev}:./${file}`])
  return result.status === 0
}

export function hasUpstream(cwd: string): boolean {
  const result = runGit(cwd, ['rev-parse', '--abbrev-ref', '@{u}'])
  return result.status === 0 && result.stdout.trim().length > 0
}

export function shortHead(cwd: string): string | null {
  const result = runGit(cwd, ['rev-parse', '--short', 'HEAD'])
  if (result.status !== 0) return null
  const sha = result.stdout.trim()
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return null
  return sha
}

export function gitIdentity(cwd: string): string {
  for (const key of ['user.name', 'user.email']) {
    const result = runGit(cwd, ['config', key])
    const value = sanitizeDisplay(result.stdout, 120)
    if (result.status === 0 && value) return value
  }
  return 'unknown'
}

function isSafeRevision(rev: string): boolean {
  if (/^[0-9a-f]{40}$/i.test(rev)) return true
  const slash = rev.indexOf('/')
  if (slash <= 0) return false
  return isSafeRemote(rev.slice(0, slash)) && isSafeBranch(rev.slice(slash + 1))
}
