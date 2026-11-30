import { spawnSync } from 'node:child_process'

import { isSafeBranch } from './config.ts'
import { currentBranch, gitIdentity } from './git.ts'
import { publicHost, redactUrls, sanitizeDisplay } from './mask.ts'

export type CheckResult = {
  __typename?: string
  name?: string
  context?: string
  status?: string
  conclusion?: string
  state?: string
}

export type PullRequest = {
  number: number
  url?: string
  state?: string
  mergeStateStatus?: string
  statusCheckRollup?: CheckResult[] | null
  headRefOid?: string
}

const PR_FIELDS = 'number,url,state,mergeStateStatus,statusCheckRollup,headRefOid'

/**
 * Lists why a pull request fails the merge gate: it is not merged, it reports no status checks, or
 * some checks are not green. Each entry is a fragment for a warning line, and an empty list means
 * the pull request passes. A check run passes when it completed as success, neutral, or skipped. A
 * commit status passes only as success.
 */
export function prProblems(pr: PullRequest): string[] {
  const problems: string[] = []
  if (pr.state !== 'MERGED') {
    problems.push(`PR #${pr.number} is ${String(pr.state ?? 'unknown').toLowerCase()}, not merged`)
  }
  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []
  if (checks.length === 0) problems.push(`PR #${pr.number} reports no status checks`)
  const failing = checks.filter((check) => !checkPassed(check))
  if (failing.length > 0) {
    const names = failing.map((check) => {
      const name = sanitizeDisplay(check.name ?? check.context ?? 'unnamed', 80)
      const state = sanitizeDisplay(
        check.conclusion || check.state || check.status || 'pending',
        40,
      ).toLowerCase()
      return `${name} (${state})`
    })
    problems.push(`checks not green: ${names.join(', ')}`)
  }
  return problems
}

/**
 * Reads a branch's pull request with `gh pr view --json`. Returns `{ pr }`, or `{ unavailable }`
 * with a short lowercase reason that fits after a colon. That covers a detached or unsafe branch
 * name, a missing or signed-out `gh`, no pull request, and output that is not JSON. Text from `gh`
 * has its URLs redacted before it is returned.
 */
export function fetchPullRequest(
  cwd: string,
  branch: string,
  fields = PR_FIELDS,
): { pr?: PullRequest; unavailable?: string } {
  if (branch === 'HEAD' || !isSafeBranch(branch)) {
    return { unavailable: `${branch} is not a branch with a pull request` }
  }
  if (!/^[A-Za-z0-9,]+$/.test(fields)) {
    return { unavailable: 'gh pr view was given an unexpected field list' }
  }
  const result = spawnSync('gh', ['pr', 'view', branch, '--json', fields], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) return { unavailable: describeGhFailure(result.error, branch) }
  if ((result.status ?? 1) !== 0) {
    return { unavailable: describeGhFailure(result.stderr || result.stdout, branch) }
  }
  try {
    const parsed: unknown = JSON.parse(result.stdout ?? '')
    if (!isRecord(parsed) || typeof parsed.number !== 'number') {
      return { unavailable: `no pull request found for ${branch}` }
    }
    return { pr: parsed as PullRequest }
  } catch {
    return { unavailable: 'gh pr view did not return JSON' }
  }
}

/**
 * Formats the one-line migrate log:
 * `sandpiper apply | when | label | host | outcome | names | user`. `null` names read `(unknown)`
 * and an empty list reads `(none)`. Each field is sanitized and any `|` becomes `/`, so the fields
 * stay separable. Pass `loggedHost()` as the host. The line goes to the terminal and the pull
 * request, and it never carries a real host.
 */
export function applyLogLine(input: {
  when: string
  label: string
  host: string
  outcome: 'applied' | 'failed'
  names: string[] | null
  user: string
}): string {
  const names =
    input.names === null ? '(unknown)' : input.names.length > 0 ? input.names.join(', ') : '(none)'
  return [
    'sandpiper apply',
    input.when,
    input.label,
    publicHost(input.host),
    input.outcome,
    names,
    input.user,
  ]
    .map((part) => sanitizeDisplay(part, 1500).replaceAll('|', '/'))
    .join(' | ')
}

/**
 * Prints the migrate log line and posts it on the branch's pull request with `gh pr comment`. It
 * uses `knownPr` when the merge gate already found the pull request, and looks it up by branch
 * otherwise. When it cannot post, it says why and asks the person to paste the line into the pull
 * request. It never throws, so recording cannot change the apply's outcome.
 */
export function recordApply(input: {
  cwd: string
  host: string
  label: string
  outcome: 'applied' | 'failed'
  names: string[] | null
  knownPr: number | null
}): void {
  let line = ''
  try {
    line = applyLogLine({
      when: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      label: input.label,
      host: input.host,
      outcome: input.outcome,
      names: input.names,
      user: gitIdentity(input.cwd),
    })
    console.log(line)
    const branch = currentBranch(input.cwd)
    let number = input.knownPr
    if (!number) {
      if (!branch) {
        console.log(
          'Not recorded: this checkout is not on a branch. Paste the line above into the pull request.',
        )
        return
      }
      const found = fetchPullRequest(input.cwd, branch, 'number')
      if (!found.pr) {
        console.log(
          `Not recorded: ${found.unavailable!}. Paste the line above into the pull request.`,
        )
        return
      }
      number = found.pr.number
    }
    const comment = spawnSync('gh', ['pr', 'comment', String(number), '--body', `\`${line}\``], {
      cwd: input.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    })
    if (comment.error || (comment.status ?? 1) !== 0) {
      const reason = describeGhFailure(
        comment.error ?? comment.stderr,
        branch ?? 'this branch',
        'gh pr comment',
      )
      console.log(
        `Could not comment on PR #${number}: ${reason}. Paste the line above into the pull request.`,
      )
      return
    }
    console.log(`Recorded on PR #${number}.`)
  } catch {
    console.log('Could not record the apply. Paste the line above into the pull request.')
  }
}

function checkPassed(check: CheckResult): boolean {
  const kind = kindName(check)
  if (kind === 'StatusContext' || !Object.hasOwn(check, 'conclusion')) {
    return check.state === 'SUCCESS'
  }
  return (
    check.status === 'COMPLETED' &&
    ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion ?? '')
  )
}

function kindName(check: CheckResult): string | undefined {
  const record = check as Record<string, unknown>
  const value = record[`${'_'.repeat(2)}typename`]
  return typeof value === 'string' ? value : undefined
}

function describeGhFailure(error: unknown, branch: string, command = 'gh pr view'): string {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
    return 'the GitHub CLI (gh) is not installed, so the pull request cannot be checked'
  }
  const raw =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : typeof error === 'object' && error !== null && 'message' in error
          ? String(error.message)
          : String(error ?? '')
  const message = sanitizeDisplay(redactUrls(raw), 180)
  if (/no pull requests? found/i.test(message)) return `no pull request found for ${branch}`
  if (/auth|log ?in/i.test(message)) return `gh is not signed in (${message})`
  if (!message) return `${command} failed`
  return `${command} failed: ${message}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
