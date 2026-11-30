import { describe, expect, it } from 'vitest'

import {
  buildCommand,
  invokePayload,
  invokeScript,
  isPayloadApplyCommand,
  spawnsPayload,
} from '../src/command.ts'
import { SECRET_URL } from './support/harness.ts'

type CommandInput = Parameters<typeof buildCommand>[0]

type Manager = {
  packageManager: 'pnpm' | 'npm' | 'yarn' | 'bun'
  yarnMajor: 1 | 2 | null
  binary: string[]
  script: (name: string) => string[]
  scriptArgs: (name: string, args: string[]) => string[]
  wrap: string[]
}

function managerAt(index: number): Manager {
  const manager = managers[index]
  if (!manager) throw new Error(`missing manager ${index}`)
  return manager
}

function pnpmManager(): Manager {
  return managerAt(0)
}

const managers: readonly Manager[] = [
  {
    packageManager: 'pnpm',
    yarnMajor: null,
    binary: ['pnpm', 'exec', '--'],
    script: (name) => ['pnpm', 'run', '--silent', name],
    scriptArgs: (name, args) => ['pnpm', 'run', '--silent', name, ...args],
    wrap: ['pnpm', 'exec', '--', 'varlock', 'run', '--'],
  },
  {
    packageManager: 'npm',
    yarnMajor: null,
    binary: ['npm', 'exec', '--'],
    script: (name) => ['npm', 'run', '--silent', name],
    scriptArgs: (name, args) => ['npm', 'run', '--silent', name, '--', ...args],
    wrap: ['npm', 'exec', '--', 'varlock', 'run', '--'],
  },
  {
    packageManager: 'yarn',
    yarnMajor: 1,
    binary: ['yarn', '--silent', 'run'],
    script: (name) => ['yarn', '--silent', 'run', name],
    scriptArgs: (name, args) => ['yarn', '--silent', name, ...args],
    wrap: ['yarn', '--silent', 'run', 'varlock', 'run', '--'],
  },
  {
    packageManager: 'yarn',
    yarnMajor: 2,
    binary: ['yarn', 'exec', '--'],
    script: (name) => ['yarn', 'run', name],
    scriptArgs: (name, args) => ['yarn', name, ...args],
    wrap: ['yarn', 'exec', '--', 'varlock', 'run', '--'],
  },
  {
    packageManager: 'bun',
    yarnMajor: null,
    binary: ['bunx'],
    script: (name) => ['bun', 'run', '--silent', name],
    scriptArgs: (name, args) => ['bun', 'run', '--silent', name, ...args],
    wrap: ['bunx', 'varlock', 'run', '--'],
  },
]

const tails = {
  'prisma 8 status': ['prisma', 'migration', 'status', '--db', SECRET_URL],
  'prisma 8 migrate': ['prisma', 'db', 'migrate', '--db', SECRET_URL, '--no-advance-ref'],
  'prisma 7 status': ['prisma', 'migrate', 'status'],
  'prisma 7 migrate': ['prisma', 'migrate', 'deploy'],
  'drizzle status': ['drizzle-kit', 'check'],
  'drizzle migrate': ['drizzle-kit', 'migrate', '--url', SECRET_URL],
  'payload status': ['payload', 'migrate:status'],
  'payload migrate': ['payload', 'migrate'],
  'supabase status': ['supabase', 'migration', 'list', `--remote=${SECRET_URL}`],
  'supabase migrate': ['supabase', 'db', 'push', `--remote=${SECRET_URL}`, '--yes'],
} as const

function input(manager: Manager, overrides: Partial<CommandInput>): CommandInput {
  return {
    packageManager: manager.packageManager,
    yarnMajor: manager.yarnMajor,
    script: null,
    tool: 'prisma',
    prismaMajor: 7,
    hasVarlock: false,
    payloadScript: null,
    payloadVercelPostgres: false,
    supabasePackage: true,
    action: 'status',
    url: SECRET_URL,
    ...overrides,
  }
}

function tailInput(name: keyof typeof tails): Partial<CommandInput> {
  if (name.startsWith('prisma 8'))
    return {
      tool: 'prisma',
      prismaMajor: 8,
      action: name.endsWith('status') ? 'status' : 'migrate',
    }
  if (name.startsWith('prisma 7'))
    return {
      tool: 'prisma',
      prismaMajor: 7,
      action: name.endsWith('status') ? 'status' : 'migrate',
    }
  if (name.startsWith('drizzle'))
    return { tool: 'drizzle', action: name.endsWith('status') ? 'status' : 'migrate' }
  if (name.startsWith('payload'))
    return { tool: 'payload', action: name.endsWith('status') ? 'status' : 'migrate' }
  return {
    tool: 'supabase',
    supabasePackage: true,
    action: name.endsWith('status') ? 'status' : 'migrate',
  }
}

describe('buildCommand defaults', () => {
  for (const manager of managers) {
    for (const [name, tail] of Object.entries(tails)) {
      it(`${manager.packageManager}${manager.yarnMajor ?? ''} ${name}`, () => {
        const built = buildCommand(input(manager, tailInput(name as keyof typeof tails)))
        const prefix = name.startsWith('payload') ? manager.binary : manager.binary
        expect(built.argv).toEqual([...prefix, ...tail])
        if (name === 'drizzle status') {
          expect(built.warnings[0]).toMatch(/no database status command/)
        } else {
          expect(built.warnings).toEqual([])
        }
      })
    }
  }

  it('accepts Prisma 8.0.0-rc.1 as major 8 once the major is known', () => {
    const built = buildCommand(
      input(pnpmManager(), { tool: 'prisma', prismaMajor: 8, action: 'migrate' }),
    )
    expect(built.argv).toEqual([
      'pnpm',
      'exec',
      '--',
      'prisma',
      'db',
      'migrate',
      '--db',
      SECRET_URL,
      '--no-advance-ref',
    ])
  })

  it.each([null, 1.5, -1])('rejects prisma major %s and names the package manager', (major) => {
    expect(() =>
      buildCommand(input(pnpmManager(), { tool: 'prisma', prismaMajor: major, action: 'status' })),
    ).toThrow(/Install dependencies with pnpm/)
    expect(() =>
      buildCommand(input(managerAt(4), { tool: 'prisma', prismaMajor: major, action: 'migrate' })),
    ).toThrow(/Install dependencies with bun/)
  })

  it('throws when there is no script and no tool', () => {
    expect(() => buildCommand(input(pnpmManager(), { tool: null }))).toThrow(/no supported tool/)
  })
})

describe('buildCommand scripts', () => {
  for (const manager of managers) {
    const label = `${manager.packageManager}${manager.yarnMajor ?? ''}`

    it(`${label} runs a script with no extra args`, () => {
      const built = buildCommand(
        input(manager, {
          script: { name: 'db:migrate', command: 'prisma migrate deploy' },
          tool: 'prisma',
          action: 'migrate',
        }),
      )
      expect(built.argv).toEqual(manager.script('db:migrate'))
      expect(built.argv.join(' ')).not.toContain(SECRET_URL)
      expect(built.argv).not.toContain('--db')
    })

    it(`${label} passes args through invokeScript`, () => {
      expect(invokeScript(manager.packageManager, manager.yarnMajor, 'generate:types', [])).toEqual(
        manager.script('generate:types'),
      )
      expect(
        invokeScript(manager.packageManager, manager.yarnMajor, 'generate:types', ['--watch']),
      ).toEqual(manager.scriptArgs('generate:types', ['--watch']))
    })
  }

  it('uses a migrate script when that is the only script name', () => {
    const built = buildCommand(
      input(pnpmManager(), {
        script: { name: 'migrate', command: 'echo migrate' },
        tool: null,
      }),
    )
    expect(built.argv).toEqual(['pnpm', 'run', '--silent', 'migrate'])
  })
})

describe('varlock wrapper', () => {
  for (const manager of managers) {
    it(`wraps ${manager.packageManager}${manager.yarnMajor ?? ''} when varlock is installed`, () => {
      const command = buildCommand(
        input(manager, { tool: 'prisma', prismaMajor: 7, action: 'status', hasVarlock: true }),
      )
      expect(command.argv).toEqual([
        ...manager.wrap,
        ...manager.binary,
        'prisma',
        'migrate',
        'status',
      ])
    })
  }

  it('does not wrap without a varlock dependency', () => {
    const built = buildCommand(input(pnpmManager(), { tool: 'drizzle', action: 'migrate' }))
    expect(built.argv[0]).toBe('pnpm')
    expect(built.argv).not.toContain('varlock')
  })

  it('does not wrap a script whose body already runs varlock', () => {
    const built = buildCommand(
      input(pnpmManager(), {
        hasVarlock: true,
        script: { name: 'db:migrate', command: 'varlock run -- prisma migrate deploy' },
        tool: 'prisma',
      }),
    )
    expect(built.argv).toEqual(['pnpm', 'run', '--silent', 'db:migrate'])
  })

  it('does not wrap the default Payload command', () => {
    for (const tool of ['payload'] as const) {
      const built = buildCommand(input(managerAt(2), { hasVarlock: true, tool, action: 'migrate' }))
      expect(built.argv).not.toContain('varlock')
      expect(built.argv).toEqual(['yarn', '--silent', 'run', 'payload', 'migrate'])
    }
  })

  it('wraps Prisma, Drizzle, and Supabase defaults', () => {
    for (const tool of ['prisma', 'drizzle', 'supabase'] as const) {
      const built = buildCommand(
        input(pnpmManager(), {
          hasVarlock: true,
          tool,
          prismaMajor: 7,
          supabasePackage: true,
          action: 'status',
        }),
      )
      expect(built.argv.slice(0, 6)).toEqual(['pnpm', 'exec', '--', 'varlock', 'run', '--'])
    }
  })

  it('does not wrap a user script that invokes payload', () => {
    for (const command of [
      'payload migrate',
      'pnpm --silent payload migrate',
      'node .bin/payload',
    ]) {
      const built = buildCommand(
        input(pnpmManager(), {
          hasVarlock: true,
          tool: 'payload',
          script: { name: 'db:migrate', command },
          action: 'migrate',
        }),
      )
      expect(built.argv).not.toContain('varlock')
      expect(built.argv).toEqual(['pnpm', 'run', '--silent', 'db:migrate'])
    }
  })

  it('uses migrate:status for an apply script and still runs that script for migrate', () => {
    const script = { name: 'db:migrate' as const, command: 'pnpm --silent payload migrate' }
    const status = buildCommand(
      input(pnpmManager(), {
        script,
        tool: null,
        hasVarlock: true,
        payloadScript: 'cross-env NODE_OPTIONS=--no-deprecation payload',
        action: 'status',
      }),
    )
    expect(status.argv).toEqual(['pnpm', 'run', '--silent', 'payload', 'migrate:status'])
    expect(status.warnings).toEqual([])

    const binary = buildCommand(
      input(pnpmManager(), {
        script: { name: 'migrate', command: 'payload migrate' },
        tool: null,
        action: 'status',
      }),
    )
    expect(binary.argv).toEqual(['pnpm', 'exec', '--', 'payload', 'migrate:status'])

    const migrate = buildCommand(
      input(pnpmManager(), {
        script,
        tool: null,
        hasVarlock: true,
        action: 'migrate',
      }),
    )
    expect(migrate.argv).toEqual(['pnpm', 'run', '--silent', 'db:migrate'])
    expect(migrate.argv).not.toContain('varlock')
  })

  it.each([
    'payload migrate',
    'pnpm --silent payload migrate',
    'cross-env NODE_OPTIONS=--no-deprecation payload migrate',
    'pnpm run payload -- migrate',
    './node_modules/.bin/payload migrate',
    'payload migrate --force-accept-warning',
    'payload --disable-transpile migrate',
    'payload --config ./payload.config.ts migrate',
    'payload --config=./payload.config.ts migrate',
    'payload -c payload.config.ts migrate',
    'payload --log-level info migrate',
    'payload --disable-transpile --log-level info migrate',
    'echo payload && payload migrate',
  ])('treats %s as the Payload apply command', (command) => {
    expect(isPayloadApplyCommand(command)).toBe(true)
  })

  it.each([
    '',
    '   ',
    'payload --config',
    'payload migrate:status',
    'payload --disable-transpile migrate:status',
    'payload --config ./payload.config.ts migrate:status',
    'payload migrate:create name',
    'payload migrate:fresh',
    'echo migrate',
    'my-payload migrate',
    'node @payloadcms/db-postgres',
    'node .bin/payload',
  ])('does not treat %s as the Payload apply command', (command) => {
    expect(isPayloadApplyCommand(command)).toBe(false)
  })

  it('sets Payload URL variables for a payload child, including a script', () => {
    expect(spawnsPayload({ command: 'pnpm --silent payload migrate' }, null)).toBe(true)
    expect(spawnsPayload({ command: 'payload migrate:status' }, null)).toBe(true)
    expect(spawnsPayload(null, 'payload')).toBe(true)
    expect(spawnsPayload({ command: 'echo migrate' }, 'payload')).toBe(false)
    expect(spawnsPayload(null, 'prisma')).toBe(false)
  })

  it('still wraps a payload project script that does not invoke payload', () => {
    for (const command of ['echo migrate', 'node @payloadcms/db-postgres', 'my-payload migrate']) {
      const built = buildCommand(
        input(pnpmManager(), {
          hasVarlock: true,
          tool: 'payload',
          script: { name: 'db:migrate', command },
          action: 'migrate',
        }),
      )
      expect(built.argv.slice(0, 6)).toEqual(['pnpm', 'exec', '--', 'varlock', 'run', '--'])
    }
  })
})

describe('payload and supabase invocation', () => {
  it('runs a payload script through the package manager', () => {
    expect(invokePayload('pnpm', null, 'payload', ['migrate:status'])).toEqual([
      'pnpm',
      'run',
      '--silent',
      'payload',
      'migrate:status',
    ])
  })

  it('passes flags to a pnpm script without a literal --, which pnpm would forward to Payload', () => {
    const args = ['migrate:create', 'add_posts', '--skip-empty']
    expect(invokePayload('pnpm', null, 'payload', args)).toEqual([
      'pnpm',
      'run',
      '--silent',
      'payload',
      ...args,
    ])
    // npm removes the `--` before the script runs, and needs it to leave `--skip-empty` alone.
    expect(invokePayload('npm', null, 'payload', args)).toEqual([
      'npm',
      'run',
      '--silent',
      'payload',
      '--',
      ...args,
    ])
  })

  it('runs the payload binary when the script is missing or blank', () => {
    expect(invokePayload('npm', null, null, ['migrate'])).toEqual([
      'npm',
      'exec',
      '--',
      'payload',
      'migrate',
    ])
    expect(invokePayload('bun', null, '   ', ['migrate'])).toEqual(['bunx', 'payload', 'migrate'])
  })

  it('calls supabase directly when only config.toml is present', () => {
    const built = buildCommand(
      input(pnpmManager(), { tool: 'supabase', supabasePackage: false, action: 'migrate' }),
    )
    expect(built.argv).toEqual(['supabase', 'db', 'push', `--remote=${SECRET_URL}`, '--yes'])
  })

  it('warns that a supabase user script is not passed the URL', () => {
    const byTool = buildCommand(
      input(pnpmManager(), {
        script: { name: 'migrate', command: 'echo go' },
        tool: 'supabase',
        supabasePackage: false,
      }),
    )
    const byPackage = buildCommand(
      input(pnpmManager(), {
        script: { name: 'migrate', command: 'echo go' },
        tool: null,
        supabasePackage: true,
      }),
    )
    const byBody = buildCommand(
      input(pnpmManager(), {
        script: { name: 'migrate', command: 'supabase db push' },
        tool: null,
        supabasePackage: false,
      }),
    )
    const quiet = buildCommand(
      input(pnpmManager(), {
        script: { name: 'migrate', command: 'echo go' },
        tool: 'prisma',
        supabasePackage: false,
      }),
    )
    for (const built of [byTool, byPackage, byBody]) {
      expect(built.warnings[0]).toMatch(/not passed the selected URL/)
      expect(built.argv).toEqual(['pnpm', 'run', '--silent', 'migrate'])
    }
    expect(quiet.warnings).toEqual([])
  })
})
