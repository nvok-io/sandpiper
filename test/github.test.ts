import { describe, expect, it, vi } from 'vitest'

import { applyLogLine, fetchPullRequest, prProblems, recordApply } from '../src/github.ts'
import { loggedHost } from '../src/mask.ts'
import { git, makeGitProject, MASKED_URL, tempDir } from './support/harness.ts'
import { capture } from './support/harness.ts'
import { getSyncCalls, onSync } from './support/state.ts'

import type { PullRequest } from '../src/github.ts'

async function withIsolatedGitConfig<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  try {
    return await fn()
  } finally {
    for (const key of keys) {
      const value = previous[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function pull(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 42,
    state: 'MERGED',
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ],
    ...overrides,
  }
}

describe('prProblems', () => {
  it('passes a merged pull request whose checks finished SUCCESS, NEUTRAL, or SKIPPED', () => {
    expect(prProblems(pull())).toEqual([])
    expect(
      prProblems(
        pull({
          statusCheckRollup: [
            { name: 'one', status: 'COMPLETED', conclusion: 'NEUTRAL' },
            { name: 'two', status: 'COMPLETED', conclusion: 'SKIPPED' },
          ],
        }),
      ),
    ).toEqual([])
  })

  it('accepts a StatusContext check only when state is SUCCESS', () => {
    expect(
      prProblems(
        pull({
          statusCheckRollup: [{ __typename: 'StatusContext', context: 'ci', state: 'SUCCESS' }],
        }),
      ),
    ).toEqual([])
    const failed = prProblems(
      pull({
        statusCheckRollup: [{ __typename: 'StatusContext', context: 'ci', state: 'FAILURE' }],
      }),
    )
    expect(failed.join('\n')).toMatch(/ci \(failure\)/)
  })

  it('warns when the pull request is not merged, has no checks, or a check is pending or failed', () => {
    expect(prProblems(pull({ state: 'OPEN', statusCheckRollup: [] })).join('\n')).toMatch(
      /not merged/,
    )
    expect(prProblems(pull({ statusCheckRollup: [] })).join('\n')).toMatch(/no status checks/)
    const pending = prProblems(
      pull({
        statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS', conclusion: '' }],
      }),
    )
    expect(pending.join('\n')).toMatch(/ci \(in_progress\)/)
  })
})

describe('fetchPullRequest', () => {
  it('returns each gh failure reason', async () => {
    const cwd = await tempDir()
    expect(fetchPullRequest(cwd, 'HEAD').unavailable).toMatch(/not a branch/)
    expect(fetchPullRequest(cwd, 'foo..bar').unavailable).toMatch(/not a branch/)
    expect(fetchPullRequest(cwd, 'feature', 'number;drop').unavailable).toMatch(
      /unexpected field list/,
    )
    expect(getSyncCalls().some((call) => call.file === 'gh')).toBe(false)

    onSync((call) =>
      call.file === 'gh'
        ? { error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }
        : undefined,
    )
    expect(fetchPullRequest(cwd, 'feature').unavailable).toMatch(/gh\) is not installed/)

    onSync((call) =>
      call.file === 'gh' ? { status: 1, stderr: 'HTTP 401: log in to continue' } : undefined,
    )
    expect(fetchPullRequest(cwd, 'feature').unavailable).toMatch(/not signed in/)

    onSync((call) =>
      call.file === 'gh' ? { status: 1, stderr: 'no pull requests found' } : undefined,
    )
    expect(fetchPullRequest(cwd, 'feature').unavailable).toMatch(
      /no pull request found for feature/,
    )

    onSync((call) => (call.file === 'gh' ? { status: 0, stdout: 'not-json' } : undefined))
    expect(fetchPullRequest(cwd, 'feature').unavailable).toBe('gh pr view did not return JSON')

    onSync((call) => (call.file === 'gh' ? { status: 0, stdout: '{}' } : undefined))
    expect(fetchPullRequest(cwd, 'feature').unavailable).toMatch(/no pull request found/)
  })
})

describe('recordApply', () => {
  it('formats the apply line the code writes', () => {
    const line = applyLogLine({
      when: '2026-01-02T03:04:05.678Z'.replace(/\.\d+Z$/, 'Z'),
      label: 'Staging',
      host: MASKED_URL,
      outcome: 'applied',
      names: ['add_users'],
      user: 'Dev',
    })
    expect(line).toBe(
      `sandpiper apply | 2026-01-02T03:04:05Z | Staging | ${MASKED_URL} | applied | add_users | Dev`,
    )
    expect(
      applyLogLine({
        when: 't',
        label: 'L',
        host: MASKED_URL,
        outcome: 'failed',
        names: null,
        user: 'u',
      }),
    ).toContain('(unknown)')
    expect(
      applyLogLine({
        when: 't',
        label: 'L',
        host: MASKED_URL,
        outcome: 'failed',
        names: [],
        user: 'u',
      }),
    ).toContain('(none)')
    expect(
      applyLogLine({
        when: 'a|b',
        label: 'L',
        host: 'user@host',
        outcome: 'applied',
        names: ['a'],
        user: 'u',
      }),
    ).toContain('(unparseable URI)')
    const hidden = applyLogLine({
      when: 't',
      label: 'Staging',
      host: loggedHost('postgresql://db.example/app'),
      outcome: 'applied',
      names: [],
      user: 'u',
    })
    expect(hidden).toContain('(not shown)')
    expect(hidden).not.toContain('(unparseable URI)')
    expect(hidden).not.toContain('postgresql://db.example/app')
    const fileUrl = applyLogLine({
      when: 't',
      label: 'Staging',
      host: loggedHost('file:./dev.db'),
      outcome: 'applied',
      names: [],
      user: 'u',
    })
    expect(fileUrl).toContain('(not shown)')
    expect(fileUrl).not.toContain('file:')
  })

  it('comments on success and prints the paste instruction otherwise, without changing the exit code', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-02T03:04:05.678Z'))
    const { cwd } = await makeGitProject()
    process.exitCode = 4
    try {
      onSync((call) => {
        if (call.file !== 'gh') return undefined
        if (call.args.includes('view')) return { status: 0, stdout: '{"number":7}' }
        return { status: 0, stdout: '' }
      })
      const recorded = await capture(async () => {
        recordApply({
          cwd,
          host: MASKED_URL,
          label: 'Staging',
          outcome: 'applied',
          names: ['add_users'],
          knownPr: null,
        })
      })
      expect(recorded.text).toContain('sandpiper apply | 2026-01-02T03:04:05Z |')
      expect(recorded.text).toContain('| applied | add_users | Dev')
      expect(recorded.text).toContain('Recorded on PR #7.')
      expect(recorded.text).not.toContain('sandpiper migrate')
      expect(process.exitCode).toBe(4)

      onSync((call) => (call.file === 'gh' ? { status: 1, stderr: 'comment failed' } : undefined))
      const failed = await capture(async () => {
        recordApply({
          cwd,
          host: MASKED_URL,
          label: 'Staging',
          outcome: 'failed',
          names: null,
          knownPr: 9,
        })
      })
      expect(failed.text).toContain('| failed | (unknown) |')
      expect(failed.text).toMatch(/Paste the line above/)

      onSync((call) =>
        call.file === 'gh' ? { status: 1, stderr: 'no pull requests found' } : undefined,
      )
      const missing = await capture(async () => {
        recordApply({
          cwd,
          host: MASKED_URL,
          label: 'Staging',
          outcome: 'applied',
          names: [],
          knownPr: null,
        })
      })
      expect(missing.text).toContain('(none)')
      expect(missing.text).toMatch(/Not recorded/)
    } finally {
      process.exitCode = undefined
      vi.useRealTimers()
    }
  })

  it('asks for a paste when the checkout is not on a branch', async () => {
    const cwd = await tempDir()
    const captured = await withIsolatedGitConfig(() =>
      capture(async () => {
        recordApply({
          cwd,
          host: MASKED_URL,
          label: 'Staging',
          outcome: 'applied',
          names: [],
          knownPr: null,
        })
      }),
    )
    expect(captured.text).toMatch(/not on a branch/)
    expect(captured.text).toContain('| unknown')
  })

  it('falls back from user.name to user.email', async () => {
    const { cwd } = await makeGitProject()
    git(cwd, ['config', '--unset', 'user.name'])
    const captured = await withIsolatedGitConfig(() =>
      capture(async () => {
        recordApply({
          cwd,
          host: MASKED_URL,
          label: 'Staging',
          outcome: 'applied',
          names: [],
          knownPr: 3,
        })
      }),
    )
    expect(captured.text).toContain('| dev@example.com')
  })
})
