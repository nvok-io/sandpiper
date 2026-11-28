import { describe, expect, it, vi } from 'vitest'

import pkg from '../package.json' with { type: 'json' }
import { createProgram } from '../src/cli.ts'
import { capture, makeProject, pick, setTty, tempDir, withCwd } from './support/harness.ts'
import { setAnswers } from './support/state.ts'

async function parseCli(argv: string[], cwd: string): Promise<{ text: string; status?: number }> {
  let status: number | undefined
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    status = typeof code === 'number' ? code : undefined
    throw new Error(`process.exit:${code ?? ''}`)
  }) as typeof process.exit)
  const restore = setTty({ stdin: false, stdout: false })
  try {
    const captured = await withCwd(cwd, () =>
      capture(async () => {
        try {
          await createProgram().parseAsync(['node', 'sandpiper', ...argv])
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('process.exit:')) return
          throw error
        }
      }),
    )
    return { text: captured.text, status }
  } finally {
    exit.mockRestore()
    restore()
  }
}

describe('commander flags', () => {
  it('prints help with no TTY and no package.json', async () => {
    const result = await parseCli(['--help'], await tempDir())
    expect(result.status).toBe(0)
    expect(result.text.replaceAll('\n', ' ')).toContain(pkg.description)
    expect(result.text).toContain('The database URL is never printed.')
    expect(result.text).toContain('The command line is never printed.')
    expect(result.text).toContain('which database to use')
  })

  it.each(['-v', '--version'])('prints the package version for %s', async (flag) => {
    const result = await parseCli([flag], await tempDir())
    expect(result.status).toBe(0)
    expect(result.text).toContain(pkg.version)
  })

  it('prints help and fails on an unknown flag', async () => {
    const result = await parseCli(['--not-a-flag'], await tempDir())
    expect(result.status).toBe(1)
    expect(result.text.replaceAll('\n', ' ')).toContain(pkg.description)
    expect(result.text).toMatch(/not-a-flag|unknown option/i)
  })

  it('calls run when there are no arguments', async () => {
    const empty = await parseCli([], await tempDir())
    expect(empty.status).toBeUndefined()
    expect(empty.text).toContain('Current directory is not a Node.js project (no package.json).')

    const cwd = await makeProject({ scripts: { migrate: 'echo migrate' } })
    setAnswers([pick('status'), pick('0')])
    const restore = setTty({ stdin: true, stdout: true })
    try {
      const captured = await withCwd(cwd, () =>
        capture(() => createProgram().parseAsync(['node', 'sandpiper'])),
      )
      expect(captured.text).toContain('No staging or production database URL is set.')
    } finally {
      restore()
    }
  })
})
