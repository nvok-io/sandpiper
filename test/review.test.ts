import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { FlowStop } from '../src/errors.ts'
import { reviewSqlFile } from '../src/review.ts'
import { capture, no, tempDir, typed, yes } from './support/harness.ts'
import { getAsked, setAnswers } from './support/state.ts'

const patterns = [
  'DROP TABLE users',
  'DROP COLUMN email',
  'DROP TYPE status',
  'DROP INDEX idx',
  'DROP CONSTRAINT pk',
  'DROP SCHEMA public',
  'ALTER COLUMN name TYPE text',
  'ALTER COLUMN "name" SET DATA TYPE text',
  'SET NOT NULL',
  'RENAME TO accounts',
  'TRUNCATE users',
  'DELETE FROM users',
]

function upFile(line: string, down = 'select 1'): string {
  return `export async function up() {\n  await db.execute(\`${line}\`)\n}\nexport async function down() {\n  await db.execute(\`${down}\`)\n}\n`
}

async function review(content: string | null, answers: Parameters<typeof setAnswers>[0]) {
  const cwd = await tempDir()
  const relative = 'src/migrations/add_users.ts'
  const absolute = join(cwd, relative)
  if (content !== null) {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(cwd, 'src/migrations'), { recursive: true })
    await writeFile(absolute, content)
  }
  setAnswers(answers)
  return {
    ...(await capture(async () => {
      try {
        await reviewSqlFile(absolute, relative)
      } catch (error) {
        if (!(error instanceof FlowStop)) throw error
        console.log(error.message)
        process.exitCode = error.exitCode
      }
    })),
    relative,
  }
}

describe('reviewSqlFile', () => {
  it.each(patterns)('requires reviewed for %s', async (line) => {
    const result = await review(upFile(line), [typed('reviewed')])
    expect(getAsked().at(-1)?.message).toContain('Type reviewed to continue')
    expect(result.raw).toContain('\u001b[31m')
    expect(result.text).toContain('could lose data')
  })

  it('asks whether a clean file looks right and does not read down', async () => {
    const clean = await review(upFile('select 1', 'DROP TABLE users'), [no])
    expect(getAsked().at(-1)?.message).toBe('Does this SQL look right?')
    expect(clean.text).not.toContain('DROP TABLE')
    expect(clean.text).toContain('Left src/migrations/add_users.ts in place')
    expect(clean.raw).toContain('\u001b[2m')

    const accepted = await review(upFile('select 1'), [yes])
    expect(accepted.text).not.toContain('Left ')
  })

  it('adds the SQLite rebuild note for a __new_ line and still requires reviewed', async () => {
    const result = await review(upFile('DROP TABLE users; CREATE TABLE __new_users'), [
      typed('nope'),
    ])
    expect(result.text).toContain('__new_')
    expect(result.text).toContain('SQLite changes columns')
    expect(result.text).toContain('Left src/migrations/add_users.ts in place')
  })

  it('requires reviewed for an unreadable file and does not print a body', async () => {
    const result = await review(null, [typed('reviewed')])
    expect(result.text).toContain('Could not read src/migrations/add_users.ts')
    expect(result.text).not.toContain('export async function')
  })

  it('requires reviewed for a file over 1_000_000 bytes and does not print the body', async () => {
    const marker = 'UNIQUE_BODY_MARKER'
    const result = await review(`${marker}${'x'.repeat(1_000_001)}`, [typed('later')])
    expect(result.text).toContain('too large to print')
    expect(result.text).not.toContain(marker)
    expect(result.text).toContain('Left src/migrations/add_users.ts in place')
  })

  it('notes when more than 400 lines are truncated and slices a long line', async () => {
    const lines = Array.from({ length: 401 }, (_, index) => `select ${index}`).join('\n')
    const truncated = await review(lines, [yes])
    expect(truncated.text).toContain('Showing 400 of 401 lines.')

    const long = `select ${'a'.repeat(600)}`
    const sliced = await review(long, [yes])
    expect(sliced.text).toContain('...')
    expect(sliced.text).not.toContain('a'.repeat(600))
  })

  it('scans the whole file when up is missing', async () => {
    const result = await review('DROP TABLE users\n', [typed('reviewed')])
    expect(result.text).toContain('DROP TABLE users')
    expect(getAsked().at(-1)?.message).toContain('Type reviewed to continue')
  })
})
