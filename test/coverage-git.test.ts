import { describe, expect, it } from 'vitest'

import {
  addedFiles,
  commitsBehind,
  currentBranch,
  fetchBaseBranch,
  gitInherit,
  mergeBase,
  migrationsDirty,
  runGit,
  shortHead,
  stagedFiles,
  worktreeStatus,
} from '../src/git.ts'
import { makeGitProject, tempDir, withPath } from './support/harness.ts'
import { onSync } from './support/state.ts'

describe('runGit failures', () => {
  it('reports a missing binary, a timeout, a thrown spawn, and a signal without a status', async () => {
    const repo = await makeGitProject({ staging: false })
    await withPath('/no/such/bin', async () => {
      expect(runGit(repo.cwd, ['status']).error).toBe('git was not found on PATH.')
      expect(gitInherit(repo.cwd, ['status'])).toBe(1)
    })
    expect(runGit(repo.cwd, ['-c', 'alias.hang=!sleep 2', 'hang'], 200).error).toBe(
      'git timed out.',
    )
    expect(runGit(repo.cwd, ['status'], -1).error).toBe('Could not run git.')
    const killed = runGit(repo.cwd, ['-c', 'alias.die=!kill -TERM $PPID', 'die'])
    expect(killed.status).toBe(1)
    expect(killed.error).toBeUndefined()
    expect(gitInherit(repo.cwd, ['-c', 'alias.die=!kill -KILL $PPID', 'die'])).toBe(1)
  })

  it('accepts a non-string child buffer and a null status from the stub', async () => {
    const repo = await makeGitProject({ staging: false })
    onSync((call) =>
      call.file === 'git'
        ? { status: 0, stdoutValue: Buffer.from('not-text'), stderrValue: Buffer.from('err') }
        : undefined,
    )
    const buffered = runGit(repo.cwd, ['status'])
    expect(buffered.stdout).toBe('')
    expect(buffered.stderr).toBe('')

    onSync((call) => (call.file === 'git' ? { status: null, stdout: '', stderr: '' } : undefined))
    expect(runGit(repo.cwd, ['status']).status).toBe(1)

    onSync((call) =>
      call.file === 'git'
        ? { error: Object.assign(new Error('full'), { code: 'ENOBUFS' }) }
        : undefined,
    )
    expect(runGit(repo.cwd, ['status']).error).toBe('Could not run git.')
  })
})

describe('revision helpers', () => {
  it('fails closed when the remote, the count, or the output is unusable', async () => {
    const repo = await makeGitProject()
    expect(commitsBehind(repo.cwd, '-origin', 'staging')).toBeNull()
    expect(commitsBehind(repo.cwd, 'origin', 'foo..bar')).toBeNull()

    onSync((call) =>
      call.file === 'git' && call.args[0] === 'rev-list' ? { status: 1, stderr: 'no' } : undefined,
    )
    expect(commitsBehind(repo.cwd, 'origin', 'staging')).toBeNull()

    onSync((call) =>
      call.file === 'git' && call.args[0] === 'rev-list'
        ? { status: 0, stdout: 'nope\n' }
        : undefined,
    )
    expect(commitsBehind(repo.cwd, 'origin', 'staging')).toBeNull()

    onSync((call) =>
      call.file === 'git' && call.args[0] === 'rev-list'
        ? { status: 0, stdout: '-3\n' }
        : undefined,
    )
    expect(commitsBehind(repo.cwd, 'origin', 'staging')).toBeNull()

    onSync((call) =>
      call.file === 'git' && call.args[0] === 'rev-parse' && call.args.includes('--short')
        ? { status: 0, stdout: 'abc\n' }
        : undefined,
    )
    expect(shortHead(repo.cwd)).toBeNull()
    onSync(() => undefined)
    expect(shortHead(await tempDir())).toBeNull()

    const sha = 'a'.repeat(40)
    expect(addedFiles(await tempDir(), sha, 'src')).toBeNull()
    expect(mergeBase(await tempDir(), 'origin', 'main')).toBeNull()
    onSync((call) =>
      call.file === 'git' && call.args[0] === 'merge-base'
        ? { status: 0, stdout: 'zz\n' }
        : undefined,
    )
    expect(mergeBase(repo.cwd, 'origin', 'staging')).toBeNull()
  })

  it('reads an unusable symref and a fallback that cannot be fetched', async () => {
    const repo = await makeGitProject({ staging: false })
    onSync((call) => {
      if (call.file !== 'git') return undefined
      if (call.args[0] === 'fetch' && call.args.includes('staging'))
        return { status: 1, stderr: 'no' }
      if (call.args[0] === 'ls-remote') return { status: 0, stdout: 'nope\n' }
      return undefined
    })
    expect(fetchBaseBranch(repo.cwd, 'origin', null)).toEqual({
      ok: false,
      message: 'Could not read the default branch on origin.',
    })

    onSync((call) => {
      if (call.file !== 'git') return undefined
      if (call.args[0] === 'fetch' && call.args.includes('staging'))
        return { status: 1, stderr: 'no' }
      if (call.args[0] === 'ls-remote') {
        return { status: 0, stdout: 'ref: refs/heads/foo..bar HEAD\n' }
      }
      return undefined
    })
    expect(fetchBaseBranch(repo.cwd, 'origin', null).ok).toBe(false)

    onSync((call) => {
      if (call.file !== 'git') return undefined
      if (call.args[0] === 'fetch' && call.args.includes('staging'))
        return { status: 1, stderr: 'no' }
      if (call.args[0] === 'ls-remote') {
        return { status: 0, stdout: 'ref: refs/heads/nope HEAD\n' }
      }
      if (call.args[0] === 'fetch' && call.args.includes('nope'))
        return { status: 1, stderr: 'missing' }
      return undefined
    })
    expect(fetchBaseBranch(repo.cwd, 'origin', null)).toEqual({
      ok: false,
      message: 'Could not fetch origin/nope.',
    })
  })

  it('returns the git error when status cannot be started', async () => {
    const repo = await makeGitProject({ staging: false })
    const loose = await tempDir()
    await withPath('/no/such/bin', async () => {
      expect(migrationsDirty(repo.cwd, 'src')).toEqual({ error: 'git was not found on PATH.' })
      expect(stagedFiles(repo.cwd)).toEqual({ error: 'git was not found on PATH.' })
      expect(worktreeStatus(repo.cwd)).toEqual({ error: 'git was not found on PATH.' })
    })
    expect(worktreeStatus(loose)).toEqual({ error: 'Could not read git status.' })
    expect(currentBranch(loose)).toBeNull()
  })
})
