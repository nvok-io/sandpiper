import { afterEach } from 'vitest'
import { vi } from 'vitest'

import { resetStubs } from './support/state.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { handleSpawn, handleSpawnSync } = await import('./support/state.ts')
  return {
    ...actual,
    spawn: (...args: unknown[]) => handleSpawn(args),
    spawnSync: (...args: unknown[]) => handleSpawnSync(actual.spawnSync as never, args),
  }
})

vi.mock('inquirer', async () => {
  const { handlePrompt } = await import('./support/state.ts')
  return {
    default: {
      prompt: (questions: unknown) => handlePrompt(questions),
    },
  }
})

afterEach(() => {
  resetStubs()
  process.exitCode = undefined
})
