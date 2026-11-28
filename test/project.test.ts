import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ProjectError } from '../src/errors.ts'
import { loadProject } from '../src/project.ts'
import {
  makeProject,
  prependPath,
  SECRET_URL,
  setPlatform,
  tempDir,
  withPath,
  writeProject,
} from './support/harness.ts'

async function expectProjectError(cwd: string, pattern: RegExp): Promise<void> {
  await expect(loadProject(cwd)).rejects.toThrow(ProjectError)
  await expect(loadProject(cwd)).rejects.toThrow(pattern)
}

describe('package.json', () => {
  it('rejects a directory with no package.json', async () => {
    const cwd = await tempDir()
    await expectProjectError(cwd, /no package\.json/)
  })

  it('rejects invalid JSON without printing the file body', async () => {
    const cwd = await makeProject({ rawPackageJson: `{\n${SECRET_URL}` })
    await expect(loadProject(cwd)).rejects.toThrow(/Invalid package\.json/)
    await expect(loadProject(cwd)).rejects.toThrow(ProjectError)
    try {
      await loadProject(cwd)
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain(SECRET_URL)
      expect(error instanceof Error ? error.message : '').not.toContain('user:secret')
    }
  })

  it('rejects a non-object', async () => {
    for (const body of ['[]', 'null', '"string"']) {
      const cwd = await makeProject({ rawPackageJson: body })
      await expectProjectError(cwd, /expected an object/)
    }
  })

  it('ignores a missing, empty, or non-string script', async () => {
    const missing = await loadProject(await makeProject())
    expect(missing.script).toBeNull()
    const empty = await loadProject(await makeProject({ scripts: {} }))
    expect(empty.script).toBeNull()
    const blank = await loadProject(
      await makeProject({ scripts: { migrate: '   ', 'db:migrate': '', other: 1 } }),
    )
    expect(blank.script).toBeNull()
  })

  it('prefers db:migrate over migrate', async () => {
    const project = await loadProject(
      await makeProject({
        scripts: { migrate: 'echo migrate', 'db:migrate': 'echo db' },
      }),
    )
    expect(project.script).toEqual({ name: 'db:migrate', command: 'echo db' })
  })
})

describe('package manager', () => {
  it('reads npm, pnpm, yarn, and bun, including a version and hash', async () => {
    const pnpm = await loadProject(await makeProject({ packageManager: 'pnpm@12.23.0+sha512.abc' }))
    expect(pnpm.packageManager).toBe('pnpm')
    expect(pnpm.packageManagerWarning).toBeNull()
    const npm = await loadProject(await makeProject({ packageManager: 'npm@10.9.2' }))
    expect(npm.packageManager).toBe('npm')
    const yarn1 = await loadProject(await makeProject({ packageManager: 'yarn@1.22.22' }))
    expect(yarn1.yarnMajor).toBe(1)
    const yarn3 = await loadProject(await makeProject({ packageManager: 'yarn@3.6.0' }))
    expect(yarn3.yarnMajor).toBe(2)
  })

  it('uses .yarnrc.yml only when the yarn version is absent', async () => {
    const classic = await loadProject(await makeProject({ packageManager: 'yarn' }))
    expect(classic.yarnMajor).toBe(1)
    const berry = await loadProject(
      await makeProject({
        packageManager: 'yarn',
        files: { '.yarnrc.yml': 'nodeLinker: node-modules\n' },
      }),
    )
    expect(berry.yarnMajor).toBe(2)
  })

  it('rejects an unsupported package manager name', async () => {
    await expectProjectError(
      await makeProject({ packageManager: 'deno@2' }),
      /Unsupported package manager "deno"/,
    )
    await expectProjectError(
      await makeProject({ packageManager: 'bad name' }),
      /Unsupported package manager in package\.json/,
    )
  })

  it('falls through an empty or non-string field to the lockfile, then npm', async () => {
    const pnpm = await loadProject(
      await makeProject({
        packageManager: null,
        lockfile: 'pnpm',
        files: { 'package-lock.json': '{}\n' },
      }),
    )
    expect(pnpm.packageManager).toBe('pnpm')
    const restoreBun = await prependPath(['bun'])
    try {
      const bun = await loadProject(await makeProject({ packageManager: null, lockfile: 'bun' }))
      expect(bun.packageManager).toBe('bun')
      const bunb = await loadProject(await makeProject({ packageManager: null, lockfile: 'bunb' }))
      expect(bunb.packageManager).toBe('bun')
    } finally {
      restoreBun()
    }
    const yarn = await loadProject(await makeProject({ packageManager: null, lockfile: 'yarn' }))
    expect(yarn.packageManager).toBe('yarn')
    expect(yarn.yarnMajor).toBe(1)
    const npm = await loadProject(await makeProject({ packageManager: null, lockfile: 'npm' }))
    expect(npm.packageManager).toBe('npm')
    const fallback = await loadProject(await makeProject({ packageManager: null }))
    expect(fallback.packageManager).toBe('npm')
    expect(fallback.packageManagerWarning).toMatch(/Using npm/)
    const numeric = await loadProject(
      await makeProject({
        rawPackageJson: '{"name":"fixture","packageManager":1}\n',
        lockfile: 'npm',
      }),
    )
    expect(numeric.packageManager).toBe('npm')
    expect(numeric.packageManagerWarning).toBeNull()
  })

  it('fails when the package manager binary is not on PATH', async () => {
    const cwd = await makeProject({ packageManager: 'pnpm@12.23.0' })
    const empty = await tempDir('sandpiper-empty-path-')
    await withPath(empty, async () => {
      await expectProjectError(cwd, /pnpm was not found on PATH/)
    })
  })

  it('finds a bun binary placed on PATH', async () => {
    const restore = await prependPath(['bun'])
    try {
      const project = await loadProject(await makeProject({ packageManager: 'bun@1.1.0' }))
      expect(project.packageManager).toBe('bun')
    } finally {
      restore()
    }
  })
})

describe('tool detection', () => {
  it('detects each tool from its packages and not from peerDependencies or a db adapter', async () => {
    const detected = await loadProject(
      await makeProject({
        dependencies: {
          prisma: '1.0.0',
          'drizzle-kit': '1.0.0',
          payload: '1.0.0',
          supabase: '1.0.0',
          '@payloadcms/db-postgres': '1.0.0',
        },
        installed: {
          prisma: '{"name":"prisma","version":"7.2.0"}\n',
          'drizzle-kit': null,
          payload: null,
          supabase: null,
          '@payloadcms/db-postgres': null,
        },
      }),
    )
    expect(detected.tools).toEqual(['prisma', 'drizzle', 'payload', 'supabase'])
    expect(detected.prismaMajor).toBe(7)
    expect(detected.adapters).toEqual(['db-postgres'])

    const peer = await loadProject(
      await makeProject({ peerDependencies: { payload: '1.0.0', prisma: '1.0.0' } }),
    )
    expect(peer.tools).toEqual([])

    const adapterOnly = await loadProject(
      await makeProject({
        dependencies: { '@payloadcms/db-postgres': '1.0.0' },
        installed: { '@payloadcms/db-postgres': null },
      }),
    )
    expect(adapterOnly.tools).toEqual([])
    expect(adapterOnly.adapters).toEqual(['db-postgres'])
  })

  it('records every payload adapter', async () => {
    const project = await loadProject(
      await makeProject({
        dependencies: {
          payload: '1.0.0',
          '@payloadcms/db-postgres': '1.0.0',
          '@payloadcms/db-vercel-postgres': '1.0.0',
          '@payloadcms/db-sqlite': '1.0.0',
          '@payloadcms/db-d1-sqlite': '1.0.0',
          '@payloadcms/db-mongodb': '1.0.0',
        },
        installed: {
          payload: null,
          '@payloadcms/db-postgres': null,
          '@payloadcms/db-vercel-postgres': null,
          '@payloadcms/db-sqlite': null,
          '@payloadcms/db-d1-sqlite': null,
          '@payloadcms/db-mongodb': null,
        },
      }),
    )
    expect(project.adapters).toEqual([
      'db-postgres',
      'db-vercel-postgres',
      'db-sqlite',
      'db-d1-sqlite',
      'db-mongodb',
    ])
    expect(project.payloadVercelPostgres).toBe(true)
  })

  it('refuses Prisma client or Drizzle ORM without the CLI', async () => {
    await expectProjectError(
      await makeProject({ dependencies: { '@prisma/client': '1.0.0' } }),
      /prisma CLI is not installed/,
    )
    await expectProjectError(
      await makeProject({ dependencies: { 'drizzle-orm': '1.0.0' } }),
      /drizzle-kit is not installed/,
    )
  })

  it('names a declared CLI that is missing from node_modules', async () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [
        { prisma: '1.0.0' },
        /prisma is declared but not installed \(node_modules\/prisma\/package\.json is missing\)/,
      ],
      [{ 'drizzle-kit': '1.0.0' }, /drizzle-kit is declared but not installed/],
      [{ payload: '1.0.0' }, /payload is declared but not installed/],
      [{ supabase: '1.0.0' }, /supabase is declared but not installed/],
      [
        { varlock: '1.0.0' },
        /varlock is declared but not installed \(node_modules\/\.bin\/varlock is missing\)/,
      ],
    ]
    for (const [dependencies, pattern] of cases) {
      await expectProjectError(await makeProject({ dependencies }), pattern)
    }
  })

  it('reads a Prisma 8 prerelease and rejects a missing or unusable version', async () => {
    const rc = await loadProject(
      await makeProject({
        dependencies: { prisma: '8.0.0-rc.1' },
        installed: { prisma: '{"name":"prisma","version":"8.0.0-rc.1"}\n' },
      }),
    )
    expect(rc.prismaMajor).toBe(8)
    await expectProjectError(
      await makeProject({
        dependencies: { prisma: '1.0.0' },
        installed: { prisma: '{"name":"prisma"}\n' },
      }),
      /has no version/,
    )
    await expectProjectError(
      await makeProject({
        dependencies: { prisma: '1.0.0' },
        installed: { prisma: '{"name":"prisma","version":"latest"}\n' },
      }),
      /not usable/,
    )
    await expectProjectError(
      await makeProject({
        dependencies: { prisma: '1.0.0' },
        installed: { prisma: '{not json' },
      }),
      /Could not read the installed Prisma version/,
    )
  })

  it('accepts Supabase from config.toml when the CLI is on PATH', async () => {
    const missing = await makeProject({
      files: { 'supabase/config.toml': 'project_id = "fixture"\n' },
    })
    await expectProjectError(missing, /Install the Supabase CLI, or add the supabase package/)
    const restore = await prependPath(['supabase'])
    try {
      const project = await loadProject(
        await makeProject({ files: { 'supabase/config.toml': 'project_id = "fixture"\n' } }),
      )
      expect(project.tools).toEqual(['supabase'])
      expect(project.supabasePackage).toBe(false)
      expect(project.supabaseConfig).toBe(true)
    } finally {
      restore()
    }
  })

  it('accepts an installed varlock bin, including the Windows cmd shim', async () => {
    const project = await loadProject(
      await makeProject({
        optionalDependencies: { varlock: '1.0.0' },
        bins: ['varlock'],
      }),
    )
    expect(project.hasVarlock).toBe(true)
    expect(project.varlockInstalled).toBe(true)

    const cwd = await tempDir()
    await writeProject(cwd, {
      'package.json': `${JSON.stringify({
        name: 'fixture',
        packageManager: 'pnpm@12.23.0',
        dependencies: { varlock: '1.0.0' },
      })}\n`,
    })
    await mkdir(join(cwd, 'node_modules/.bin'), { recursive: true })
    await writeFile(join(cwd, 'node_modules/.bin/varlock.cmd'), '@echo off\n')
    const restore = setPlatform('win32')
    try {
      const windows = await loadProject(cwd)
      expect(windows.varlockInstalled).toBe(true)
    } finally {
      restore()
    }
  })

  it('reads generate scripts and sandpiper defaults', async () => {
    const project = await loadProject(
      await makeProject({
        scripts: { 'generate:types': 'payload generate:types', 'generate:importmap': '   ' },
      }),
    )
    expect(project.hasGenerateTypes).toBe(true)
    expect(project.hasGenerateImportmap).toBe(false)
    expect(project.config.schemaFile).toBe('.env.schema')
    expect(project.config.commitMessage).toBe('chore: migrations')
    expect(project.payloadScript).toBeNull()
  })

  it('keeps a payload script and a devDependency varlock', async () => {
    const project = await loadProject(
      await makeProject({
        scripts: { payload: 'payload' },
        devDependencies: { varlock: '1.0.0', payload: '1.0.0' },
        installed: { payload: null },
        bins: ['varlock'],
      }),
    )
    expect(project.payloadScript).toBe('payload')
    expect(project.hasVarlock).toBe(true)
  })
})

describe('unreadable project files', () => {
  it('reports a directory that cannot be inspected', async () => {
    const cwd = await makeProject()
    const hidden = join(cwd, 'blocked')
    await mkdir(hidden)
    await writeFile(join(hidden, 'package.json'), '{}\n')
    await chmod(hidden, 0o000)
    try {
      await expect(loadProject(join(hidden))).rejects.toThrow(
        /Could not inspect the project|no package\.json|Could not read package\.json/,
      )
    } finally {
      await chmod(hidden, 0o755)
    }
  })
})
