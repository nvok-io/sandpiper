import { afterEach, describe, expect, it, vi } from 'vitest'

import { capture, makeProject, setTty, withCwd } from './support/harness.ts'
import { failNextPrompt, resetStubs } from './support/state.ts'

async function loadIndex(
  promptError: unknown,
): Promise<{ text: string; exitCode: number | undefined }> {
  vi.resetModules()
  resetStubs()
  failNextPrompt(promptError)
  const cwd = await makeProject({ scripts: { migrate: 'echo migrate' } })
  const previousArgv = process.argv
  process.argv = ['node', 'sandpiper']
  const restore = setTty({ stdin: true, stdout: true })
  try {
    return await withCwd(cwd, () =>
      capture(async () => {
        await import('../src/index.ts')
      }),
    )
  } finally {
    process.argv = previousArgv
    restore()
  }
}

describe('index exit codes', () => {
  afterEach(() => {
    vi.resetModules()
  })

  it('sets exit code 130 for ExitPromptError and prints nothing', async () => {
    const error = new Error('User force closed the prompt')
    error.name = 'ExitPromptError'
    const result = await loadIndex(error)
    expect(result.exitCode).toBe(130)
    expect(result.text).not.toContain('User force closed the prompt')
  })

  it('prints a thrown Error and sets exit code 1', async () => {
    const result = await loadIndex(new Error('boom from the prompt'))
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain('boom from the prompt')
  })

  it('prints a non-Error throw and sets exit code 1', async () => {
    const result = await loadIndex('plain failure')
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain('plain failure')
  })
})
