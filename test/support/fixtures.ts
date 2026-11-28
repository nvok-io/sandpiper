import { MASKED_URL, SECRET_URL } from './harness.ts'

import type { SpawnCall, SpawnResult, SyncCall, SyncResult } from './state.ts'

export const STAGING_SCHEMA = `# @sensitive
DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}
`

export const BOTH_SCHEMA = `# @sensitive
DATABASE_URL_STAGING_UNPOOLED=${SECRET_URL}
# @sensitive
DATABASE_URL_PRODUCTION_UNPOOLED=${SECRET_URL}
`

export function rowsMarker(body: unknown): string {
  return `@@sandpiper-rows@@${JSON.stringify(body)}\n`
}

export function payloadTable(
  rows: readonly { name: string; batch?: string; ran: 'Yes' | 'No' }[],
): string {
  const lines = ['│ Name │ Batch │ Ran │']
  for (const row of rows) lines.push(`│ ${row.name} │ ${row.batch ?? ''} │ ${row.ran} │`)
  return `${lines.join('\n')}\n`
}

export function prismaText(options: {
  pending?: readonly string[]
  unknown?: readonly string[]
  upToDate?: boolean
}): string {
  const parts: string[] = []
  if (options.pending) {
    parts.push('Following migrations have not yet been applied:', ...options.pending, '')
  }
  if (options.unknown) {
    parts.push('missing from the local migrations directory:', ...options.unknown, '')
  }
  if (options.upToDate) parts.push('Database schema is up to date!')
  return parts.join('\n')
}

export function supabaseTable(rows: readonly (readonly [string, string])[]): string {
  const lines = ['│ Local │ Remote │']
  for (const [local, remote] of rows) lines.push(`│ ${local} │ ${remote} │`)
  return `${lines.join('\n')}\n`
}

export function toolSpawn(handlers: {
  status?: SpawnResult
  rows?: SpawnResult
  migrate?: SpawnResult
  script?: SpawnResult
  fallback?: SpawnResult
}): (call: SpawnCall) => SpawnResult {
  return (call) => {
    const args = call.args
    if (args.some((arg) => arg.includes('migration-rows-'))) {
      return handlers.rows ?? { status: 0, stdout: rowsMarker({ rows: [] }) }
    }
    if (
      args.includes('migrate:status') ||
      args.includes('status') ||
      args.includes('check') ||
      args.includes('list')
    ) {
      return handlers.status ?? { status: 0, stdout: '' }
    }
    // A user script is `pnpm|npm|bun run --silent <name>` or `yarn --silent`.
    if (args.includes('--silent')) return handlers.script ?? handlers.migrate ?? { status: 0 }
    if (args.includes('migrate') || args.includes('deploy') || args.includes('push')) {
      return handlers.migrate ?? { status: 0 }
    }
    return handlers.fallback ?? handlers.migrate ?? { status: 0, stdout: '' }
  }
}

export function mergedPull(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 42,
    url: 'https://github.com/example/repo/pull/42',
    state: 'MERGED',
    mergeStateStatus: 'CLEAN',
    headRefOid: 'a'.repeat(40),
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ],
    ...overrides,
  })
}

export function ghHandler(
  options: { view?: SyncResult; comment?: SyncResult } = {},
): (call: SyncCall) => SyncResult | undefined {
  return (call) => {
    if (call.file !== 'gh') return undefined
    if (call.args.includes('view')) {
      return options.view ?? { status: 0, stdout: mergedPull() }
    }
    if (call.args.includes('comment')) return options.comment ?? { status: 0, stdout: '' }
    return { status: 1, stderr: 'unexpected gh' }
  }
}

export function opHandler(result: SyncResult): (call: SyncCall) => SyncResult | undefined {
  return (call) => (call.file === 'op' ? result : undefined)
}

export function chainSync(
  ...handlers: readonly ((call: SyncCall) => SyncResult | undefined)[]
): (call: SyncCall) => SyncResult | undefined {
  return (call) => {
    for (const handler of handlers) {
      const result = handler(call)
      if (result) return result
    }
    return undefined
  }
}

export function assertMasked(text: string): void {
  expectMasked(text)
}

function expectMasked(text: string): void {
  if (!text.includes(MASKED_URL)) {
    throw new Error(`expected masked host in:\n${text}`)
  }
}
