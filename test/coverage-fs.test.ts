import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { parseSandpiperConfig } from '../src/config.ts'
import { ProjectError } from '../src/errors.ts'
import { loadProject } from '../src/project.ts'
import { discoverTargets, readSchemaFile, resolveTarget } from '../src/schema.ts'
import { makeProject, SECRET_URL, tempDir, writeProject } from './support/harness.ts'

import type { Target } from '../src/schema.ts'

const fsControl = vi.hoisted(() => ({
  statCode: '' as string,
  statSuffix: '',
  realpathThrow: null as unknown,
  realpathSuffix: '',
  streamMissing: false,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (fsControl.realpathThrow !== null && String(args[0]).endsWith(fsControl.realpathSuffix)) {
        const error = fsControl.realpathThrow
        fsControl.realpathThrow = null
        throw error
      }
      return actual.realpath(...args)
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const path = String(args[0])
      if (fsControl.statCode && path.endsWith(fsControl.statSuffix)) {
        const code = fsControl.statCode
        fsControl.statCode = ''
        throw Object.assign(new Error('stat failed'), { code })
      }
      return actual.stat(...args)
    },
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const { PassThrough } = await import('node:stream')
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      if (!fsControl.streamMissing) return actual.createReadStream(...args)
      fsControl.streamMissing = false
      const stream = new PassThrough()
      queueMicrotask(() => {
        stream.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }))
      })
      return stream
    },
  }
})

const config = parseSandpiperConfig(undefined)

function envTarget(): Target {
  return {
    label: 'Staging',
    key: 'DATABASE_URL_STAGING',
    token: 'STAGING',
    value: { kind: 'envfile' },
    sensitive: true,
    requiresMerge: false,
    bare: false,
    extras: [],
  }
}

describe('filesystem races the schema reader cannot see twice', () => {
  it('treats a schema that disappears after its path is resolved as absent', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, { '.env.schema': 'DATABASE_URL_STAGING=\n' })
    fsControl.statCode = 'ENOENT'
    fsControl.statSuffix = '.env.schema'
    expect(await readSchemaFile(cwd, '.env.schema')).toBeNull()

    fsControl.statCode = 'EACCES'
    fsControl.statSuffix = '.env.schema'
    await expect(readSchemaFile(cwd, '.env.schema')).rejects.toThrow(/Could not read \.env\.schema/)
  })

  it('skips an env file that disappears or cannot be streamed', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, {
      '.env.schema': 'DATABASE_URL_STAGING=\n',
      '.env': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    const schemaText = await readSchemaFile(cwd, '.env.schema')
    const target = discoverTargets({ config, schemaText, env: {} }).targets[0]
    if (!target) throw new Error('missing target')

    fsControl.statCode = 'ENOENT'
    fsControl.statSuffix = '/.env'
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(/is blank/)

    fsControl.statCode = 'EACCES'
    fsControl.statSuffix = '/.env'
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(/Could not read \.env/)

    fsControl.streamMissing = true
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(/is blank/)
  })

  it('ignores a thrown string and a schema stat that misses during current-env lookup', async () => {
    const cwd = await tempDir()
    await writeFile(join(cwd, '.env.schema'), 'DATABASE_URL_STAGING=\n')
    fsControl.realpathThrow = 'not-an-error'
    fsControl.realpathSuffix = '.env.schema'
    await expect(readSchemaFile(cwd, '.env.schema')).rejects.toThrow(/Could not read \.env\.schema/)

    await writeProject(cwd, {
      '.env.schema': '# @currentEnv=preview\nDATABASE_URL_STAGING=\n',
      '.env.preview': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    fsControl.statCode = 'ENOENT'
    fsControl.statSuffix = '.env.schema'
    const target = envTarget()
    await expect(resolveTarget(target, '.env.schema', cwd)).rejects.toThrow(/is blank/)

    fsControl.statCode = 'EACCES'
    fsControl.statSuffix = '.env.schema'
    await expect(resolveTarget(envTarget(), '.env.schema', cwd)).rejects.toThrow(
      /Could not read the schema file/,
    )
  })

  it('reports a package stat code that is not an errno and a long parse error', async () => {
    const missing = await makeProject({ dependencies: { payload: '1.0.0' } })
    fsControl.statCode = 'weird'
    fsControl.statSuffix = 'payload/package.json'
    await expect(loadProject(missing)).rejects.toThrow(/Could not inspect the project \(unknown\)/)

    const prisma = await makeProject({
      dependencies: { prisma: '7.1.0' },
      installed: { prisma: '{"name":"prisma-marker","version":"7.1.0"}\n' },
    })
    const original = JSON.parse
    const errors = [new Error(`\u0001${'y'.repeat(250)}`), 'plain', new Error('\u0001\u0002')]
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      if (String(text).includes('prisma-marker')) {
        const error = errors.shift()
        throw error
      }
      return original(text)
    })
    try {
      await expect(loadProject(prisma)).rejects.toThrow(ProjectError)
      await expect(loadProject(prisma)).rejects.toThrow(/plain/)
      await expect(loadProject(prisma)).rejects.toThrow(/invalid JSON/)
    } finally {
      spy.mockRestore()
    }
  })
})
