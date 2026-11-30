import { spawnSync } from 'node:child_process'

import { isSafeBranch, isSafeRemote } from './config.ts'
import { sanitizeDisplay } from './mask.ts'

export type GitResult = {
  status: number
  stdout: string
  stderr: string
  error?: string
}

/**
 * Runs git synchronously with output captured and returns its status, stdout, and stderr. It never
 * throws. A missing binary, a timeout (30 seconds by default), or any other spawn failure returns
 * status 1 with a short `error` sentence. `GIT_TERMINAL_PROMPT=0` keeps git from asking for
 * credentials.
 */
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

/**
 * Runs git with the terminal attached, so the person sees its output and can answer its prompts,
 * and returns its exit status. Returns 1 when git cannot start or a signal kills it.
 */
export function gitInherit(cwd: string, args: readonly string[]): number {
  const result = spawnSync('git', args, { cwd, stdio: 'inherit', env: process.env })
  if (result.error) return 1
  return result.status ?? 1
}

/**
 * Returns the checked-out branch name, or `null` when git fails or the name is not safe to pass
 * back to git. A detached HEAD comes back as `HEAD`.
 */
export function currentBranch(cwd: string): string | null {
  const result = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (result.status !== 0) return null
  const name = result.stdout.trim()
  if (!name || !isSafeBranch(name)) return null
  return name
}

/**
 * Fetches the branch this one merges into and returns its name. A configured `baseBranch` is
 * fetched as given. Otherwise it tries `staging`, then the remote's default branch. Returns
 * `{ ok: false, message }` with a sentence fit to print when a name is unsafe or git cannot fetch.
 * Each git call may take up to two minutes.
 */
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

/**
 * Counts the commits on `remote/branch` that HEAD does not have. Returns `null` when a name is
 * unsafe or git cannot count, so an unknown count is never read as zero.
 */
export function commitsBehind(cwd: string, remote: string, branch: string): number | null {
  if (!isSafeRemote(remote) || !isSafeBranch(branch)) return null
  const result = runGit(cwd, ['rev-list', '--count', `HEAD..${remote}/${branch}`])
  if (result.status !== 0) return null
  const count = Number(result.stdout.trim())
  if (!Number.isInteger(count) || count < 0) return null
  return count
}

/**
 * Reports whether `dir` has uncommitted changes, untracked files included. Returns `{ error }` with
 * a sentence fit to print when git cannot answer.
 */
export function migrationsDirty(cwd: string, dir: string): { dirty: boolean } | { error: string } {
  const result = runGit(cwd, ['status', '--porcelain', '--', dir])
  if (result.error) return { error: result.error }
  if (result.status !== 0) {
    return { error: 'Could not check whether the migrations folder has uncommitted changes.' }
  }
  return { dirty: result.stdout.trim().length > 0 }
}

/**
 * Reports whether commits that touch `dir` are on HEAD but not on its upstream. A non-zero status
 * usually means the branch has no upstream, so any git failure reads as `no-upstream`. The apply
 * continues either way.
 */
export function unpushedState(cwd: string, dir: string): 'unpushed' | 'no-upstream' | 'clean' {
  const result = runGit(cwd, ['log', '--oneline', '@{u}..HEAD', '--', dir])
  if (result.status !== 0) return 'no-upstream'
  if (result.stdout.trim()) return 'unpushed'
  return 'clean'
}

/** Lists the paths staged in the git index. Returns `{ error }` when git cannot read the index. */
export function stagedFiles(cwd: string): string[] | { error: string } {
  const result = runGit(cwd, ['diff', '--cached', '--name-only'])
  if (result.error) return { error: result.error }
  if (result.status !== 0) return { error: 'Could not read the git index.' }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/**
 * Returns the `git status --porcelain` lines for the whole worktree, untracked files included.
 * Callers compare two snapshots to see what a step changed. Returns `{ error }` when git cannot
 * answer.
 */
export function worktreeStatus(cwd: string): string[] | { error: string } {
  const result = runGit(cwd, ['status', '--porcelain'])
  if (result.error) return { error: result.error }
  if (result.status !== 0) return { error: 'Could not read git status.' }
  return result.stdout.split('\n').filter((line) => line.length > 0)
}

/**
 * Lists the files under `dir` that were added between commit `fromSha` and HEAD. Returns `null`
 * when `fromSha` is not a full 40-character SHA or git fails.
 */
export function addedFiles(cwd: string, fromSha: string, dir: string): string[] | null {
  if (!/^[0-9a-f]{40}$/i.test(fromSha)) return null
  const result = runGit(cwd, ['diff', '--name-only', '--diff-filter=A', fromSha, 'HEAD', '--', dir])
  if (result.status !== 0) return null
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/**
 * Returns the full SHA of the merge base of HEAD and `remote/branch`. Returns `null` when a name is
 * unsafe, git fails, or the output is not a SHA.
 */
export function mergeBase(cwd: string, remote: string, branch: string): string | null {
  if (!isSafeRemote(remote) || !isSafeBranch(branch)) return null
  const result = runGit(cwd, ['merge-base', 'HEAD', `${remote}/${branch}`])
  if (result.status !== 0) return null
  const sha = result.stdout.trim()
  if (!/^[0-9a-f]{40}$/i.test(sha)) return null
  return sha
}

/**
 * Reports whether `rev` names a commit in the local repository. Only a full SHA or a
 * `remote/branch` ref is accepted. Anything else returns false without running git.
 */
export function hasCommit(cwd: string, rev: string): boolean {
  if (!isSafeRevision(rev)) return false
  const result = runGit(cwd, ['cat-file', '-e', `${rev}^{commit}`])
  return result.status === 0
}

/**
 * Reports whether `file` exists in commit `rev`, relative to the current directory. Returns false
 * without running git for an unsafe revision, or for a path that starts with `-` or contains `..`
 * or a NUL.
 */
export function commitHasPath(cwd: string, rev: string, file: string): boolean {
  if (!isSafeRevision(rev)) return false
  if (file.startsWith('-') || file.includes('\0') || file.includes('..')) return false
  const result = runGit(cwd, ['cat-file', '-e', `${rev}:./${file}`])
  return result.status === 0
}

/** Reports whether the current branch has an upstream to push to. */
export function hasUpstream(cwd: string): boolean {
  const result = runGit(cwd, ['rev-parse', '--abbrev-ref', '@{u}'])
  return result.status === 0 && result.stdout.trim().length > 0
}

/** Returns HEAD's abbreviated SHA, or `null` when there is no commit yet or git fails. */
export function shortHead(cwd: string): string | null {
  const result = runGit(cwd, ['rev-parse', '--short', 'HEAD'])
  if (result.status !== 0) return null
  const sha = result.stdout.trim()
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return null
  return sha
}

/**
 * Returns git's `user.name`, or `user.email` when no name is set, for the migrate log. The value is
 * sanitized and capped at 120 characters. Returns `unknown` when neither is configured.
 */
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
