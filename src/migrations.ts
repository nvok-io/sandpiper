import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { isInside } from './config.ts'
import { ProjectError } from './errors.ts'
import { stripAnsi } from './mask.ts'

import type { SandpiperConfig } from './config.ts'
import type { ToolId } from './project.ts'

export type StatusRow = {
  name: string
  batch: number | null
  ran: boolean
}

export type DbRow = {
  name: string
  batch: number | null
}

const DEV_ROW = 'dev'

/**
 * Returns the folder a tool keeps migrations in by default: `src/migrations` for Payload,
 * `prisma/migrations` for Prisma, and `supabase/migrations` for the Supabase CLI. Drizzle sets its
 * folder in `drizzle.config`, which Sandpiper does not load, so it returns `null`.
 */
export function defaultMigrationsDir(tool: ToolId): string | null {
  switch (tool) {
    case 'payload':
      return 'src/migrations'
    case 'prisma':
      return 'prisma/migrations'
    case 'supabase':
      return 'supabase/migrations'
    case 'drizzle':
      return null
    default:
      return assertNever(tool)
  }
}

/**
 * Returns the configured `migrationsDir`, or else the tool's default folder. `null` means Sandpiper
 * does not know where the migrations are.
 */
export function migrationsDirFor(config: SandpiperConfig, tool: ToolId | null): string | null {
  if (config.migrationsDir) return config.migrationsDir
  if (!tool) return null
  return defaultMigrationsDir(tool)
}

/**
 * Returns the migrations folders that Migrate checks for uncommitted changes. That is the
 * configured folder, the selected tool's default, or, when no tool is selected, the default folder
 * of every detected tool. Drizzle adds none.
 */
export function guardDirs(
  config: SandpiperConfig,
  tool: ToolId | null,
  tools: readonly ToolId[],
): string[] {
  if (config.migrationsDir) return [config.migrationsDir]
  if (tool) {
    const dir = defaultMigrationsDir(tool)
    return dir ? [dir] : []
  }
  const dirs: string[] = []
  for (const candidate of tools) {
    const dir = defaultMigrationsDir(candidate)
    if (dir && !dirs.includes(dir)) dirs.push(dir)
  }
  return dirs
}

/**
 * Reports whether a `payload_migrations` row is the `dev` row with batch -1 that Payload's dev mode
 * writes when it pushes the schema. Migrate refuses a database that has it, and the pending and
 * unknown lists ignore it.
 */
export function isDevRow(row: DbRow): boolean {
  return row.name === DEV_ROW && Number(row.batch) === -1
}

/**
 * Returns the migration name for a Payload migration file: the base name up to its first dot.
 * Returns `null` for a file that is not `.ts` or `.js`, for `index.ts` or `index.js`, and for a
 * name that `safeMigrationName` rejects.
 */
export function payloadMigrationName(file: string): string | null {
  const base = file.split('/').pop()!
  if (!/\.(ts|js)$/.test(base) || /^index\.(ts|js)$/.test(base)) return null
  const name = base.split('.')[0]!
  return safeMigrationName(name)
}

/**
 * Returns `name` when it is safe to print and compare, or `null`. A safe name starts with a letter
 * or digit, has at most 161 letters, digits, `_`, `.`, or `-`, and contains no `..`, so nothing
 * URL-like reaches the terminal.
 */
export function safeMigrationName(name: string): string | null {
  if (name.includes('://') || name.includes('@') || name.includes('..')) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/.test(name)) return null
  return name
}

/**
 * Maps a repository path under `migrationsDir` to the tool's migration ID: the Payload file name,
 * the Prisma migration folder, or the leading digits of a Supabase file. Returns `null` for a path
 * outside the folder, a nested Payload path, Prisma's `migration_lock.toml`, any Drizzle path, or
 * an unsafe name.
 */
export function idFromRepoPath(
  tool: ToolId,
  migrationsDir: string,
  repoPath: string,
): string | null {
  const prefix = `${migrationsDir.replace(/\/$/g, '')}/`
  if (!repoPath.startsWith(prefix)) return null
  const rest = repoPath.slice(prefix.length)
  if (!rest || rest.includes('..')) return null
  switch (tool) {
    case 'payload':
      if (rest.includes('/')) return null
      return payloadMigrationName(rest)
    case 'prisma': {
      const folder = rest.split('/')[0]
      if (!folder || folder === 'migration_lock.toml' || folder.startsWith('.')) return null
      return safeMigrationName(folder)
    }
    case 'supabase': {
      const base = rest.split('/')[0]!
      const version = /^(\d{8,})/.exec(base)?.[1]
      return version ? safeMigrationName(version) : null
    }
    case 'drizzle':
      return null
    default:
      return assertNever(tool)
  }
}

/**
 * Reads the migrations folder and maps each migration ID to its repository path. For Prisma that
 * path is the folder's `migration.sql`. A missing folder returns an empty map. Throws a
 * `ProjectError` when `dir` is outside the project or cannot be read.
 */
export async function listMigrationIds(
  cwd: string,
  dir: string,
  tool: ToolId,
): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const root = join(cwd)
  const absolute = join(cwd, dir)
  if (!isInside(root, absolute)) {
    throw new ProjectError(`${dir} is outside the project.`)
  }
  let entries: string[]
  try {
    entries = await readdir(absolute)
  } catch (error) {
    if (isMissing(error)) return found
    throw new ProjectError(`Could not read ${dir}.`)
  }
  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const repoPath = `${dir}/${entry}`
    if (tool === 'prisma') {
      try {
        const info = await stat(join(absolute, entry))
        if (!info.isDirectory()) continue
      } catch {
        continue
      }
      const name = safeMigrationName(entry)
      if (name) found.set(name, `${dir}/${entry}/migration.sql`)
      continue
    }
    const name = idFromRepoPath(tool, dir, repoPath)
    if (name) found.set(name, repoPath)
  }
  return found
}

/**
 * Turns file paths from git into the sorted, de-duplicated migration IDs they add. Paths that are
 * not migrations are dropped.
 */
export function namesFromAddedFiles(
  tool: ToolId,
  migrationsDir: string,
  files: readonly string[],
): string[] {
  const names = new Set<string>()
  for (const file of files) {
    const normalized = file.replaceAll('\\', '/')
    const name = idFromRepoPath(tool, migrationsDir, normalized)
    if (name) names.add(name)
  }
  return [...names].toSorted()
}

/**
 * Parses the Name / Batch / Ran table that `payload migrate:status` prints. Rows with an unsafe
 * name are dropped, and `No migrations found` or `No pending migrations` without a table is an
 * empty list. Null means the table was not there, which is different from an empty migration list.
 */
export function parsePayloadStatus(text: string): StatusRow[] | null {
  const plain = stripAnsi(text)
  let header: string[] | undefined
  const rows: StatusRow[] = []
  for (const line of plain.split(/\r?\n/)) {
    if (!line.includes('│')) continue
    const cells = line
      .split('│')
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (!header) {
      if (cells.includes('Name') && cells.includes('Ran')) header = cells
      continue
    }
    if (cells.length !== header.length) continue
    const record: Record<string, string> = {}
    header.forEach((key, index) => {
      record[key] = cells[index]!
    })
    const name = safeMigrationName(record.Name!)
    if (!name) continue
    const batch = record.Batch ? Number(record.Batch) : null
    rows.push({ name, batch: Number.isFinite(batch) ? batch : null, ran: record.Ran === 'Yes' })
  }
  if (header) return rows
  if (/No migrations found/i.test(plain) || /No pending migrations/i.test(plain)) return []
  return null
}

/**
 * Parses Prisma's status output into pending migrations and migrations the database has that the
 * folder does not. Returns `null` when the output has neither list nor an up-to-date message, so
 * the caller refuses instead of guessing.
 */
export function parsePrismaStatus(text: string): { pending: string[]; unknown: string[] } | null {
  const plain = stripAnsi(text)
  const pending = sectionNames(plain, [
    /following migrations? have not yet been applied:/i,
    /the following migration\(s\) have not yet been applied:/i,
    /the migrations have not yet been applied:/i,
    /pending migrations:/i,
  ])
  const unknown = sectionNames(plain, [
    /missing from the local migrations directory:?/i,
    /applied to the database but missing[^:\n]*:/i,
  ])
  const upToDate =
    /database schema is up to date/i.test(plain) ||
    /your database is now in sync/i.test(plain) ||
    /database is up to date/i.test(plain) ||
    /no pending migrations/i.test(plain) ||
    /no migration found/i.test(plain)
  if (pending === null && unknown === null && !upToDate) return null
  return { pending: pending ?? [], unknown: unknown ?? [] }
}

/**
 * Parses the Local / Remote table from `supabase migration list`. A version only in Local is
 * pending, and one only in Remote is unknown. Returns `null` when no table header was found.
 */
export function parseSupabaseStatus(text: string): { pending: string[]; unknown: string[] } | null {
  const plain = stripAnsi(text)
  let localIndex = -1
  let remoteIndex = -1
  const pending: string[] = []
  const unknown: string[] = []
  let sawHeader = false
  for (const line of plain.split(/\r?\n/)) {
    const cells = tableCells(line)
    if (!cells) continue
    if (!sawHeader) {
      localIndex = cells.findIndex((cell) => /^local$/i.test(cell))
      remoteIndex = cells.findIndex((cell) => /^remote$/i.test(cell))
      if (localIndex >= 0 && remoteIndex >= 0) sawHeader = true
      continue
    }
    const local = versionId(cells[localIndex] ?? '')
    const remote = versionId(cells[remoteIndex] ?? '')
    if (local && !remote) pending.push(local)
    if (remote && !local) unknown.push(remote)
  }
  if (!sawHeader) return null
  return { pending, unknown }
}

/**
 * Returns the repository migrations that have no row in the migrations table, in repository order.
 * The `dev` row is ignored.
 */
export function pendingFromRows(repo: readonly string[], rows: readonly DbRow[]): string[] {
  const ran = new Set(rows.filter((row) => !isDevRow(row)).map((row) => row.name))
  return repo.filter((name) => !ran.has(name))
}

/**
 * Returns the migrations the database records that the repository does not have, sorted and without
 * duplicates. The `dev` row is ignored, and a name that is not safe to print reads
 * `(unreadable name)`.
 */
export function unknownFromRows(repo: readonly string[], rows: readonly DbRow[]): string[] {
  const repoSet = new Set(repo)
  const names = rows
    .filter((row) => !isDevRow(row) && !repoSet.has(row.name))
    .map((row) => safeMigrationName(row.name) ?? '(unreadable name)')
  return [...new Set(names)].toSorted()
}

function sectionNames(text: string, headers: readonly RegExp[]): string[] | null {
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (!headers.some((pattern) => pattern.test(line))) continue
    const names: string[] = []
    const sameLine = line.split(':').slice(1).join(':')
    for (const part of sameLine.split(/[\s,]+/)) {
      const name = migrationToken(part)
      if (name) names.push(name)
    }
    for (let next = index + 1; next < lines.length; next += 1) {
      const value = lines[next]!.trim()
      if (!value) {
        if (names.length > 0) break
        continue
      }
      const name = migrationToken(value)
      if (!name) break
      names.push(name)
    }
    return names
  }
  return null
}

function migrationToken(value: string): string | null {
  const trimmed = value.trim().replace(/^[-*]\s+/, '')
  return safeMigrationName(trimmed)
}

function tableCells(line: string): string[] | null {
  if (!/[|│]/.test(line)) return null
  if (/^[\s|│+-]*$/.test(line)) return null
  const parts = line.split(/[|│]/).map((cell) => cell.trim())
  // A box row both opens and closes with a delimiter, so the split adds an empty
  // cell on each end. A blank first column (remote-only Supabase row) does not.
  const boxed = /^\s*[|│]/.test(line) && /[|│]\s*$/.test(line)
  if (boxed && parts[0] === '') parts.shift()
  if (boxed && parts[parts.length - 1] === '') parts.pop()
  return parts
}

function versionId(cell: string): string | null {
  if (!cell || cell === '-' || /^n\/?a$/i.test(cell)) return null
  const digits = /^(\d{8,})/.exec(cell)?.[1]
  if (digits) return safeMigrationName(digits)
  return safeMigrationName(cell)
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
}

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`)
}
