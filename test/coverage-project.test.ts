import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ProjectError } from '../src/errors.ts'
import { loadProject } from '../src/project.ts'
import { makeProject, prependPath, tempDir, withCwd, withPath } from './support/harness.ts'

describe('project edges', () => {
  it('treats a blank packageManager as absent and searches an empty PATH entry', async () => {
    const blank = await loadProject(await makeProject({ packageManager: '   ', lockfile: 'npm' }))
    expect(blank.packageManager).toBe('npm')
    expect(blank.packageManagerWarning).toBeNull()

    const empty = await makeProject({ packageManager: '' })
    await withPath('', async () => {
      await expect(loadProject(empty)).rejects.toThrow(/npm was not found on PATH/)
    })
    await withPath(undefined, async () => {
      await expect(loadProject(empty)).rejects.toThrow(/npm was not found on PATH/)
    })

    const decoy = await tempDir('sandpiper-decoy-')
    await mkdir(join(decoy, 'pnpm'))
    const bin = await tempDir('sandpiper-bin-')
    await writeFile(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const cwd = await makeProject({ packageManager: 'pnpm@12.23.0' })
    await withPath(`${decoy}:${bin}`, async () => {
      const project = await loadProject(cwd)
      expect(project.packageManager).toBe('pnpm')
    })

    const here = await tempDir('sandpiper-dot-')
    await writeFile(join(here, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    await withCwd(here, () =>
      withPath(':', async () => {
        const project = await loadProject(await makeProject({ packageManager: 'pnpm@12.23.0' }))
        expect(project.packageManager).toBe('pnpm')
      }),
    )
  })

  it('reports a prisma or payload directory that cannot be read', async () => {
    const prisma = await makeProject({ dependencies: { prisma: '1.0.0' } })
    const prismaDir = join(prisma, 'node_modules/prisma')
    await mkdir(prismaDir, { recursive: true })
    await chmod(prismaDir, 0o000)
    try {
      await expect(loadProject(prisma)).rejects.toThrow(ProjectError)
      await expect(loadProject(prisma)).rejects.toThrow(
        /Could not read node_modules\/prisma\/package.json/,
      )
    } finally {
      await chmod(prismaDir, 0o755)
    }

    const payload = await makeProject({ dependencies: { payload: '1.0.0' } })
    const payloadDir = join(payload, 'node_modules/payload')
    await mkdir(payloadDir, { recursive: true })
    await chmod(payloadDir, 0o000)
    try {
      await expect(loadProject(payload)).rejects.toThrow(/Could not inspect the project/)
    } finally {
      await chmod(payloadDir, 0o755)
    }
  })

  it('keeps a long package.json parse error inside the message limit', async () => {
    const cwd = await makeProject({ rawPackageJson: `{${'x'.repeat(400)}` })
    try {
      await loadProject(cwd)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectError)
      expect(error instanceof Error ? error.message.length : 0).toBeLessThan(400)
    }
  })

  it('finds a command through a PATH that prependPath installed', async () => {
    const restore = await prependPath(['pnpm'])
    try {
      const project = await loadProject(await makeProject({ packageManager: 'pnpm@12.23.0' }))
      expect(project.packageManager).toBe('pnpm')
    } finally {
      restore()
    }
  })
})
