import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { streamCommand } from './execute.ts'
import { redactUrls, sanitizeDisplay, stripAnsi } from './mask.ts'

import type { DbRow } from './migrations.ts'

export type RowsRead =
  | { ok: true; rows: DbRow[]; missingTable: boolean }
  | { ok: false; error: string }

const ROWS_MARKER = '@@sandpiper-rows@@'

// Dynamic import runs after PAYLOAD_MIGRATING is set. A static import would be
// hoisted above that assignment. The file lives under node_modules so Node can
// resolve the project's `payload` package, and it is deleted when the read ends.
const ROWS_SCRIPT = `// Written by sandpiper and deleted after it runs. Read-only.
process.env.PAYLOAD_MIGRATING = 'true'
const report = (result) =>
  new Promise((resolve) =>
    process.stdout.write(${JSON.stringify(ROWS_MARKER)} + JSON.stringify(result) + '\\n', resolve),
  )
try {
  const { pathToFileURL } = await import('node:url')
  const { default: payload } = await import('payload')
  const { findConfig } = await import('payload/node')
  const loaded = await import(pathToFileURL(findConfig()).href)
  const config = await (loaded.default ?? loaded)
  await payload.init({ config, disableOnInit: true })
  let result
  try {
    const { docs } = await payload.find({
      collection: 'payload-migrations',
      depth: 0,
      limit: 0,
      pagination: false,
    })
    result = { rows: docs.map((doc) => ({ name: doc.name, batch: doc.batch })) }
  } catch (error) {
    const text = String(error?.message) + ' ' + String(error?.cause?.message ?? '')
    if (!/does not exist|no such table/i.test(text)) throw error
    result = { rows: [], missingTable: true }
  }
  await report(result)
} catch (error) {
  await report({ error: String(error?.message ?? error).split('\\n')[0] })
}
`

/**
 * Reads the `payload_migrations` rows through `payload run` and a temporary read-only script.
 * `argv` is the `payload run` command without a script path. The script is written under
 * `node_modules/.cache/sandpiper`, run with `PAYLOAD_MIGRATING=true` and its output hidden, and
 * deleted afterwards. `missingTable` is true when the table does not exist yet. A failure returns
 * `{ ok: false, error }` with a short reason that has its URLs redacted.
 */
export async function readMigrationRows(input: {
  cwd: string
  argv: string[]
  env: NodeJS.ProcessEnv
}): Promise<RowsRead> {
  const directory = join(input.cwd, 'node_modules', '.cache', 'sandpiper')
  const fileName = `migration-rows-${process.pid}-${randomBytes(8).toString('hex')}.mjs`
  const file = join(directory, fileName)
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(file, ROWS_SCRIPT, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  } catch {
    return { ok: false, error: 'could not write the read-only migration query' }
  }

  try {
    const relative = `node_modules/.cache/sandpiper/${fileName}`
    const result = await streamCommand({
      cwd: input.cwd,
      argv: [...input.argv, relative],
      env: { ...input.env, PAYLOAD_MIGRATING: 'true' },
      echo: false,
    })
    const line = stripAnsi(result.output)
      .split(/\r?\n/)
      .find((text) => text.includes(ROWS_MARKER))
    if (!line) {
      return {
        ok: false,
        error: result.status === 0 ? 'the query script printed nothing' : 'payload run failed',
      }
    }
    const parsed: unknown = JSON.parse(line.slice(line.indexOf(ROWS_MARKER) + ROWS_MARKER.length))
    if (!isRecord(parsed))
      return { ok: false, error: 'the query script returned an unexpected result' }
    if (typeof parsed.error === 'string') {
      return { ok: false, error: sanitizeDisplay(redactUrls(parsed.error), 240) }
    }
    const rows = Array.isArray(parsed.rows) ? parsed.rows.flatMap(readRow) : []
    return { ok: true, rows, missingTable: parsed.missingTable === true }
  } catch {
    return { ok: false, error: 'the query script returned an unexpected result' }
  } finally {
    await rm(file, { force: true })
  }
}

function readRow(value: unknown): DbRow[] {
  if (!isRecord(value) || typeof value.name !== 'string') return []
  const batch = typeof value.batch === 'number' ? value.batch : null
  return [{ name: value.name, batch }]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
