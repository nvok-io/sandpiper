import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { parseSandpiperConfig } from '../src/config.ts'
import { EnvError, ProjectError } from '../src/errors.ts'
import { listMigrationIds } from '../src/migrations.ts'
import { loadProject } from '../src/project.ts'
import { discoverTargets, readSchemaFile, resolveTarget } from '../src/schema.ts'
import { makeProject, SECRET_URL, tempDir, writeProject } from './support/harness.ts'

import type { Target } from '../src/schema.ts'

// Each control fails the next matching call once. EACCES stands in for chmod 000,
// which root ignores, so these tests behave the same for every user.
const fsControl = vi.hoisted(() => ({
  statCode: '' as string,
  statSuffix: '',
  readFileCode: '',
  readFileSuffix: '',
  readdirCode: '',
  readdirSuffix: '',
  realpathThrow: null as unknown,
  realpathSuffix: '',
  streamCode: '',
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (fsControl.readdirCode && String(args[0]).endsWith(fsControl.readdirSuffix)) {
        const code = fsControl.readdirCode
        fsControl.readdirCode = ''
        throw Object.assign(new Error('readdir failed'), { code })
      }
      return actual.readdir(...args)
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (fsControl.readFileCode && String(args[0]).endsWith(fsControl.readFileSuffix)) {
        const code = fsControl.readFileCode
        fsControl.readFileCode = ''
        throw Object.assign(new Error('readFile failed'), { code })
      }
      return actual.readFile(...args)
    },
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
      if (!fsControl.streamCode) return actual.createReadStream(...args)
      const code = fsControl.streamCode
      fsControl.streamCode = ''
      const stream = new PassThrough()
      queueMicrotask(() => {
        stream.emit('error', Object.assign(new Error('stream failed'), { code }))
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

    fsControl.streamCode = 'ENOENT'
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

describe('paths the operating system refuses to read', () => {
  it('reports a migrations directory that cannot be listed', async () => {
    const root = await tempDir()
    await mkdir(join(root, 'blocked'))
    fsControl.readdirCode = 'EACCES'
    fsControl.readdirSuffix = '/blocked'
    await expect(listMigrationIds(root, 'blocked', 'payload')).rejects.toThrow(
      /Could not read blocked/,
    )
  })

  it('reports a package.json, a Prisma manifest, or a Payload manifest that cannot be read', async () => {
    const cwd = await makeProject()
    const blocked = join(cwd, 'blocked')
    await mkdir(blocked)
    await writeFile(join(blocked, 'package.json'), '{}\n')
    fsControl.readFileCode = 'EACCES'
    fsControl.readFileSuffix = 'blocked/package.json'
    await expect(loadProject(blocked)).rejects.toThrow(/Could not read package\.json \(EACCES\)/)

    const prisma = await makeProject({
      dependencies: { prisma: '1.0.0' },
      installed: { prisma: null },
    })
    fsControl.readFileCode = 'EACCES'
    fsControl.readFileSuffix = 'node_modules/prisma/package.json'
    const prismaFailure = loadProject(prisma)
    await expect(prismaFailure).rejects.toThrow(ProjectError)
    await expect(prismaFailure).rejects.toThrow(
      /Could not read node_modules\/prisma\/package\.json \(EACCES\)/,
    )

    const payload = await makeProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
    })
    fsControl.statCode = 'EACCES'
    fsControl.statSuffix = 'node_modules/payload/package.json'
    await expect(loadProject(payload)).rejects.toThrow(/Could not inspect the project \(EACCES\)/)
  })

  it('reports a schema file or the directory holding it that cannot be read', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, { 'hidden/schema': 'KEY=value\n' })
    fsControl.realpathThrow = Object.assign(new Error('realpath failed'), { code: 'EACCES' })
    fsControl.realpathSuffix = 'hidden/schema'
    await expect(readSchemaFile(cwd, 'hidden/schema')).rejects.toThrow(
      /Could not read hidden\/schema/,
    )

    const nested = await tempDir()
    await writeProject(nested, {
      'nested/.env.schema': '# @currentEnv=preview\nDATABASE_URL_STAGING=\n',
    })
    fsControl.realpathThrow = Object.assign(new Error('realpath failed'), { code: 'EACCES' })
    fsControl.realpathSuffix = 'nested/.env.schema'
    await expect(resolveTarget(envTarget(), 'nested/.env.schema', nested)).rejects.toThrow(
      /Could not read the schema file/,
    )
  })

  it('reports an env file that cannot be opened', async () => {
    const cwd = await tempDir()
    await writeProject(cwd, {
      '.env.schema': 'DATABASE_URL_STAGING=\n',
      '.env': `DATABASE_URL_STAGING=${SECRET_URL}\n`,
    })
    fsControl.streamCode = 'EACCES'
    const failure = resolveTarget(envTarget(), '.env.schema', cwd)
    await expect(failure).rejects.toThrow(EnvError)
    await expect(failure).rejects.toThrow(/Could not read \.env\./)
  })
})
