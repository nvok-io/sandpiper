import { readFile, stat } from 'node:fs/promises'

import { stripAnsi } from './mask.ts'
import { cancel, confirm, info, typeToContinue, warn, PHRASES } from './prompts.ts'

// Line patterns, not a SQL parser. The down function is not read. A comment that
// happens to contain one of these words is flagged too.
const RISKY_SQL = [
  /\bDROP\s+(TABLE|COLUMN|TYPE|INDEX|CONSTRAINT|SCHEMA)\b/i,
  /\bALTER\s+COLUMN\s+"?[\w]+"?\s+(SET\s+DATA\s+)?TYPE\b/i,
  /\bSET\s+NOT\s+NULL\b/i,
  /\bRENAME\b/i,
  /\bTRUNCATE\b/i,
  /\bDELETE\s+FROM\b/i,
]

const MAX_REVIEW_BYTES = 1_000_000
const MAX_PRINTED_LINES = 400

/**
 * Prints the `up` function of a new migration for review, with risky lines in red: DROP, a column
 * type change, SET NOT NULL, RENAME, TRUNCATE, and DELETE FROM. It matches line patterns, so it
 * does not parse SQL and does not read the `down` function. When a line is flagged, or the file is
 * too large or cannot be read, the person must type `reviewed`. Otherwise they confirm the SQL,
 * with a default of No. Any other answer cancels and leaves the file in place, uncommitted.
 */
export async function reviewSqlFile(absolutePath: string, relativePath: string): Promise<void> {
  console.log(`\nReview ${relativePath}`)
  info(
    'This review matches line patterns. It does not parse SQL, and it does not read the down function.',
  )

  const size = await fileSize(absolutePath)
  if (size === null) {
    warn(`Could not read ${relativePath}.`)
    const typed = await typeToContinue(PHRASES.reviewed)
    if (!typed) cancel(leftInPlace(relativePath))
    return
  }
  if (size > MAX_REVIEW_BYTES) {
    warn(`${relativePath} is too large to print here.`)
    const typed = await typeToContinue(PHRASES.reviewed)
    if (!typed) cancel(leftInPlace(relativePath))
    return
  }

  const source = stripAnsi(await readFile(absolutePath, 'utf8'))
  const up = /export async function up[\s\S]*?(?=export async function down)/.exec(source)
  const body = (up?.[0] ?? source).split('\n')
  const risky = body.filter((line) => RISKY_SQL.some((pattern) => pattern.test(line)))

  console.log()
  const printed = body.slice(0, MAX_PRINTED_LINES)
  for (const line of printed) {
    const flagged = RISKY_SQL.some((pattern) => pattern.test(line))
    console.log(flagged ? chalkLine(line, true) : chalkLine(line, false))
  }
  if (body.length > printed.length) {
    info(`Showing ${printed.length} of ${body.length} lines.`)
  }

  if (risky.length > 0) {
    warn(
      `${risky.length} statement(s) could lose data or break the currently deployed code (highlighted above).`,
    )
    if (body.some((line) => line.includes('__new_'))) {
      info(
        'SQLite changes columns by rebuilding the table (CREATE __new_x, INSERT ... SELECT, DROP x, RENAME). Check that the INSERT copies every column you need to keep.',
      )
    }
    const typed = await typeToContinue(PHRASES.reviewed)
    if (!typed) cancel(leftInPlace(relativePath))
    return
  }

  const looksRight = await confirm('Does this SQL look right?', false)
  if (!looksRight) cancel(leftInPlace(relativePath))
}

function leftInPlace(relativePath: string): string {
  return `Left ${relativePath} in place, uncommitted, for you to inspect or delete.`
}

function chalkLine(line: string, risky: boolean): string {
  const text = `  ${line.length > 500 ? `${line.slice(0, 500)}...` : line}`
  return risky ? `\x1b[31m${text}\x1b[0m` : `\x1b[2m${text}\x1b[0m`
}

async function fileSize(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size
  } catch {
    return null
  }
}
