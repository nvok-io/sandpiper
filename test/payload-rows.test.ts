import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { readMigrationRows } from '../src/payload-rows.ts'
import { rowsMarker } from './support/fixtures.ts'
import { capture, SECRET_URL, tempDir } from './support/harness.ts'
import { getSpawnCalls, onSpawn } from './support/state.ts'

const argv = ['pnpm', 'exec', '--', 'payload', 'run']

describe('readMigrationRows', () => {
  it('reports a write failure and does not spawn', async () => {
    const cwd = await tempDir()
    await mkdir(join(cwd, 'node_modules/.cache'), { recursive: true })
    await writeFile(join(cwd, 'node_modules/.cache/sandpiper'), 'not a directory')
    const result = await readMigrationRows({ cwd, argv, env: {} })
    expect(result).toEqual({ ok: false, error: 'could not write the read-only migration query' })
    expect(getSpawnCalls()).toHaveLength(0)
  })

  it('distinguishes a missing marker on success and failure', async () => {
    const cwd = await tempDir()
    onSpawn(() => ({ status: 0, stdout: 'no marker\n' }))
    expect(await readMigrationRows({ cwd, argv, env: {} })).toEqual({
      ok: false,
      error: 'the query script printed nothing',
    })
    onSpawn(() => ({ status: 2, stdout: 'no marker\n' }))
    expect(await readMigrationRows({ cwd, argv, env: {} })).toEqual({
      ok: false,
      error: 'payload run failed',
    })
  })

  it('rejects non-JSON and redacts an error string', async () => {
    const cwd = await tempDir()
    onSpawn(() => ({ status: 0, stdout: '@@sandpiper-rows@@not-json\n' }))
    expect(await readMigrationRows({ cwd, argv, env: {} })).toEqual({
      ok: false,
      error: 'the query script returned an unexpected result',
    })
    onSpawn(() => ({
      status: 0,
      stdout: rowsMarker({ error: `failed ${SECRET_URL}` }),
    }))
    const failed = await readMigrationRows({ cwd, argv, env: {} })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error).toContain('[redacted]')
      expect(failed.error).not.toContain('user:secret')
      expect(failed.error).not.toContain('db.example')
    }
  })

  it('returns rows, a missing table, and drops a row without a string name', async () => {
    const cwd = await tempDir()
    onSpawn(() => ({
      status: 0,
      stdout: rowsMarker({
        rows: [
          { name: 'add_users', batch: 1 },
          { name: 'next', batch: 'nope' },
          { batch: 2 },
          { name: 3 },
        ],
      }),
    }))
    const captured = await capture(() =>
      readMigrationRows({ cwd, argv, env: {} }).then(() => undefined),
    )
    expect(captured.text).not.toContain('add_users')
    onSpawn(() => ({
      status: 0,
      stdout: rowsMarker({
        rows: [{ name: 'add_users', batch: 1 }, { batch: 2 }, { name: 'next' }],
        missingTable: false,
      }),
    }))
    const rows = await readMigrationRows({ cwd, argv, env: {} })
    expect(rows).toEqual({
      ok: true,
      missingTable: false,
      rows: [
        { name: 'add_users', batch: 1 },
        { name: 'next', batch: null },
      ],
    })
    onSpawn(() => ({ status: 0, stdout: rowsMarker({ rows: [], missingTable: true }) }))
    expect(await readMigrationRows({ cwd, argv, env: {} })).toEqual({
      ok: true,
      rows: [],
      missingTable: true,
    })
  })

  it('removes the temp script afterward', async () => {
    const cwd = await tempDir()
    onSpawn(() => ({ status: 0, stdout: rowsMarker({ rows: [] }) }))
    await readMigrationRows({ cwd, argv, env: {} })
    const script = getSpawnCalls()
      .flatMap((call) => call.args)
      .find((arg) => arg.includes('migration-rows-'))
    expect(script).toBeTruthy()
    expect(existsSync(join(cwd, script ?? ''))).toBe(false)
    expect(getSpawnCalls()[0]?.env.PAYLOAD_MIGRATING).toBe('true')
  })
})
