import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  expectExit,
  git,
  gitCommands,
  makeGitProject,
  makeProject,
  no,
  OP_REF,
  pick,
  runIn,
  spawnCommands,
  askedMessages,
  trackFeature,
  typed,
  yes,
} from './support/harness.ts'
import { getAsked, getSpawnCalls, type SpawnCall, type SpawnResult } from './support/state.ts'

const cleanSql = "export function up() {\n  return 'select 1'\n}\n"

async function payloadRepo(files: Record<string, string> = {}) {
  const repo = await makeGitProject({
    dependencies: { payload: '1.0.0' },
    installed: { payload: null },
    files,
  })
  trackFeature(repo.cwd)
  return repo
}

function writeCreated(cwd: string, names: readonly string[], body = cleanSql): void {
  const dir = join(cwd, 'src/migrations')
  mkdirSync(dir, { recursive: true })
  for (const name of names) writeFileSync(join(dir, name), body)
  writeFileSync(join(dir, 'index.ts'), 'export {}\n')
}

function createCall(): SpawnCall | undefined {
  return getSpawnCalls().find((call) => call.args.includes('migrate:create'))
}

function onGenerate(
  cwd: string,
  options: {
    types?: (call: SpawnCall) => SpawnResult
    created?: readonly string[]
    createStatus?: number
  } = {},
): (call: SpawnCall) => SpawnResult {
  return (call) => {
    if (call.args.includes('generate:types')) return options.types?.(call) ?? { status: 0 }
    if (call.args.includes('generate:importmap')) return { status: 0 }
    if (call.args.includes('migrate:create')) {
      if (options.created && options.created.length > 0) writeCreated(cwd, options.created)
      return { status: options.createStatus ?? 0 }
    }
    return { status: 0 }
  }
}

describe('generate gates', () => {
  it('refuses a project without payload and a mongo-only project', async () => {
    const plain = await runIn(await makeProject({ scripts: { migrate: 'echo migrate' } }), {
      answers: [pick('generate')],
    })
    expect(plain.text).toContain('Generate is only available for Payload.')
    expectExit(plain, 1)

    const mongo = await makeGitProject({
      dependencies: { payload: '1.0.0', '@payloadcms/db-mongodb': '1.0.0' },
      installed: { payload: null },
    })
    const halted = await runIn(mongo.cwd, { answers: [pick('generate')] })
    expect(halted.text).toContain('only uses @payloadcms/db-mongodb')
    expect(askedMessages()).toEqual(['What do you want to do?'])
  })

  it('continues when another adapter is present and when the adapter list is empty', async () => {
    const mixed = await makeGitProject({
      dependencies: {
        payload: '1.0.0',
        '@payloadcms/db-mongodb': '1.0.0',
        '@payloadcms/db-postgres': '1.0.0',
      },
      installed: { payload: null },
    })
    const result = await runIn(mixed.cwd, { answers: [pick('generate'), no] })
    expect(askedMessages()).toContain('Continue and create the initial migration?')
    expect(result.text).toContain('Cancelled.')
    expectExit(result, 0)
  })

  it('halts when other files are already staged, before writing anything', async () => {
    const { cwd } = await payloadRepo()
    writeFileSync(join(cwd, 'extra.txt'), 'x\n')
    git(cwd, ['add', 'extra.txt'])
    const result = await runIn(cwd, { answers: [pick('generate')] })
    expect(result.text).toContain('Other files are already staged')
    expect(result.text).toContain('Nothing has been written.')
    expectExit(result, 1)
  })

  it('cancels the initial migration, and skips that confirm once a migration exists', async () => {
    const { cwd } = await payloadRepo()
    const cancelled = await runIn(cwd, { answers: [pick('generate'), no] })
    expect(getAsked()[1]?.default).toBe(false)
    expect(cancelled.text).toContain('Cancelled.')

    const later = await payloadRepo({ 'src/migrations/old.ts': 'export {}\n' })
    const named = await runIn(later.cwd, { answers: [pick('generate'), typed('bad name')] })
    expect(askedMessages()).not.toContain('Continue and create the initial migration?')
    expect(named.text).toContain(
      'Migration names must be letters, numbers, underscores, or hyphens.',
    )
    expect(spawnCommands().some((command) => command.includes('migrate:create'))).toBe(false)
  })
})

describe('generate preflight', () => {
  it('halts when the branch is behind and warns when the comparison cannot be made', async () => {
    const behind = await payloadRepo()
    git(behind.cwd, ['checkout', 'staging'])
    writeFileSync(join(behind.cwd, 'newer.txt'), 'n\n')
    git(behind.cwd, ['add', 'newer.txt'])
    git(behind.cwd, ['commit', '-m', 'newer'])
    git(behind.cwd, ['push', 'origin', 'staging'])
    git(behind.cwd, ['checkout', 'feature'])
    const halted = await runIn(behind.cwd, { answers: [pick('generate'), yes] })
    expect(halted.text).toContain('behind origin/staging')
    expectExit(halted, 1)

    const { cwd } = await payloadRepo()
    git(cwd, ['remote', 'remove', 'origin'])
    const skipped = await runIn(cwd, { answers: [pick('generate'), yes, no] })
    expect(askedMessages()).toContain('Continue without that check?')
    expect(skipped.text).toContain('Cancelled.')

    const continued = await runIn(cwd, {
      answers: [pick('generate'), yes, yes, typed('bad name')],
    })
    expect(continued.text).toContain('letters, numbers, underscores, or hyphens')
  })

  it('warns on the base branch, main, and master', async () => {
    for (const branch of ['staging', 'main', 'master'] as const) {
      const { cwd } = await payloadRepo()
      if (branch === 'master') git(cwd, ['checkout', '-b', 'master'])
      else {
        git(cwd, ['checkout', branch])
        git(cwd, ['merge', '--ff-only', 'feature'])
      }
      const result = await runIn(cwd, { answers: [pick('generate'), yes, no] })
      expect(result.text).toContain(`You are on ${branch}.`)
      expect(result.text).toContain('Cancelled.')
    }
  })

  it('halts a dirty migrations folder and a checkout that is not a repository', async () => {
    const dirty = await payloadRepo({ 'src/migrations/old.ts': 'export {}\n' })
    writeFileSync(join(dirty.cwd, 'src/migrations/notes.txt'), 'dirty\n')
    const halted = await runIn(dirty.cwd, { answers: [pick('generate')] })
    expect(halted.text).toContain('src/migrations already has uncommitted changes')
    expectExit(halted, 1)

    const loose = await makeProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
    })
    const result = await runIn(loose, { answers: [pick('generate')] })
    expect(result.text).toContain('Could not read the git index.')
    expectExit(result, 1)
  })

  it('prints the same shell-export warning as status', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      env: { DATABASE_URL: OP_REF },
      answers: [pick('generate'), yes, typed('bad name')],
    })
    expect(result.text).toContain(OP_REF)
    expect(result.text).toContain('Unset it unless you mean to develop against it.')
    expect(result.text).not.toContain('(unparseable URI)')
  })
})

describe('generate files and commit', () => {
  it('uses the payload binary when the generate scripts are missing, and a project script when it exists', async () => {
    const { cwd } = await payloadRepo()
    await runIn(cwd, {
      answers: [pick('generate'), yes, typed('bad name')],
    })
    expect(spawnCommands().some((command) => command.includes('payload generate:types'))).toBe(true)

    const scripted = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      scripts: {
        'generate:types': 'payload generate:types',
        'generate:importmap': 'payload generate:importmap',
      },
    })
    trackFeature(scripted.cwd)
    const failed = await runIn(scripted.cwd, {
      answers: [pick('generate'), yes],
      spawn: (call) => (call.args.includes('generate:types') ? { status: 9 } : { status: 0 }),
    })
    expect(spawnCommands().some((command) => command.includes('run --silent generate:types'))).toBe(
      true,
    )
    expect(spawnCommands().some((command) => command.includes('migrate:create'))).toBe(false)
    expectExit(failed, 9)
  })

  it('lists generated files that changed and says when they are already current', async () => {
    const changed = await payloadRepo()
    const listed = await runIn(changed.cwd, {
      answers: [pick('generate'), yes, typed('bad name')],
      spawn: onGenerate(changed.cwd, {
        types: () => {
          writeFileSync(join(changed.cwd, 'payload-types.ts'), 'export {}\n')
          return { status: 0 }
        },
      }),
    })
    expect(listed.text).toContain('Generated files changed')
    expect(listed.text).toContain('payload-types.ts')

    const current = await payloadRepo()
    const quiet = await runIn(current.cwd, {
      answers: [pick('generate'), yes, typed('bad name')],
      spawn: onGenerate(current.cwd),
    })
    expect(quiet.text).toContain('Types and import map already up to date')
  })

  it('defaults a blank first name to initial and omits a blank later name', async () => {
    const first = await payloadRepo()
    await runIn(first.cwd, {
      answers: [pick('generate'), yes, typed(''), no],
      spawn: onGenerate(first.cwd, { created: ['initial.ts'] }),
    })
    expect(spawnCommands().find((command) => command.includes('migrate:create'))).toContain(
      'initial',
    )

    const later = await payloadRepo({ 'src/migrations/old.ts': 'export {}\n' })
    await runIn(later.cwd, {
      answers: [pick('generate'), typed('')],
      spawn: onGenerate(later.cwd),
    })
    const created = spawnCommands().find((command) => command.includes('migrate:create')) ?? ''
    expect(created.split('migrate:create ')[1]).toBe('--skip-empty')
  })

  it('keeps --skip-empty a flag when a pnpm project has a payload script', async () => {
    // pnpm forwards a literal `--` to the script, and Payload reads every argument after it as a
    // positional. `payload -- migrate:create --skip-empty` named the migration `__skip_empty`.
    const blank = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      scripts: { payload: 'cross-env NODE_OPTIONS=--no-deprecation payload' },
      files: { 'src/migrations/old.ts': 'export {}\n' },
    })
    trackFeature(blank.cwd)
    await runIn(blank.cwd, {
      answers: [pick('generate'), typed('')],
      spawn: onGenerate(blank.cwd),
    })
    expect(createCall()?.file).toBe('pnpm')
    expect(createCall()?.args).toEqual([
      'run',
      '--silent',
      'payload',
      'migrate:create',
      '--skip-empty',
    ])

    const named = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      scripts: { payload: 'payload' },
      files: { 'src/migrations/old.ts': 'export {}\n' },
    })
    trackFeature(named.cwd)
    await runIn(named.cwd, {
      answers: [pick('generate'), typed('add_posts')],
      spawn: onGenerate(named.cwd),
    })
    expect(createCall()?.args).toEqual([
      'run',
      '--silent',
      'payload',
      'migrate:create',
      'add_posts',
      '--skip-empty',
    ])
  })

  it('removes a folder it created when Payload writes nothing, including after a failed create', async () => {
    const empty = await payloadRepo()
    const none = await runIn(empty.cwd, {
      answers: [pick('generate'), yes, typed('initial')],
      spawn: onGenerate(empty.cwd, { created: [] }),
    })
    expect(none.text).toContain('No schema changes detected. Nothing to do.')
    expect(existsSync(join(empty.cwd, 'src/migrations'))).toBe(false)
    expect(askedMessages()).not.toContain('Commit these files as their own commit?')

    const failed = await payloadRepo()
    const halted = await runIn(failed.cwd, {
      answers: [pick('generate'), yes, typed('initial')],
      spawn: onGenerate(failed.cwd, { created: [], createStatus: 4 }),
    })
    expectExit(halted, 4)
    expect(existsSync(join(failed.cwd, 'src/migrations'))).toBe(false)
  })

  it('does not commit when the only new file is the index', async () => {
    const { cwd } = await payloadRepo({ 'src/migrations/old.ts': 'export {}\n' })
    const result = await runIn(cwd, {
      answers: [pick('generate'), typed('next')],
      spawn: onGenerate(cwd, { created: ['index.ts'] }),
    })
    expect(result.text).toContain('No schema changes detected. Nothing to do.')
    expect(git(cwd, ['log', '-1', '--format=%s'])).toBe('project\n')
  })

  it('reviews each new file, leaves them when the commit is declined, and commits the default message', async () => {
    const declined = await payloadRepo()
    const left = await runIn(declined.cwd, {
      answers: [pick('generate'), yes, typed('initial'), yes, no],
      spawn: onGenerate(declined.cwd, { created: ['initial.ts'] }),
    })
    expect(askedMessages()).toContain('Does this SQL look right?')
    expect(left.text).toContain('Skipped. Commit them yourself')
    expect(existsSync(join(declined.cwd, 'src/migrations/initial.ts'))).toBe(true)
    expect(git(declined.cwd, ['log', '-1', '--format=%s'])).toBe('project\n')

    const committed = await payloadRepo()
    const done = await runIn(committed.cwd, {
      answers: [pick('generate'), yes, typed(''), yes, yes, typed(''), no],
      spawn: onGenerate(committed.cwd, { created: ['initial.ts'] }),
    })
    expect(git(committed.cwd, ['log', '-1', '--format=%s'])).toBe('chore: migrations\n')
    expect(done.text).toContain('Committed')
    expect(done.text).not.toContain('Pushed.')
    expect(done.text).toContain('only applies cleanly to an empty database')
  })

  it('reviews two files and halts if another file is staged before the commit', async () => {
    const { cwd } = await payloadRepo()
    const result = await runIn(cwd, {
      answers: [
        pick('generate'),
        yes,
        typed('initial'),
        yes,
        {
          value: true,
          sideEffect: () => {
            writeFileSync(join(cwd, 'extra.txt'), 'x\n')
            git(cwd, ['add', 'extra.txt'])
          },
        },
      ],
      spawn: onGenerate(cwd, { created: ['one.ts', 'two.ts'] }),
    })
    expect(
      askedMessages().filter((message) => message === 'Does this SQL look right?'),
    ).toHaveLength(2)
    expect(result.text).toContain('uncommitted')
    expect(result.text).toContain('Do not rerun Generate')
    expectExit(result, 1)
  })

  it('pushes with and without an upstream, and still prints the closing note when the push fails', async () => {
    const tracked = await payloadRepo({ 'src/migrations/old.ts': 'export {}\n' })
    const pushed = await runIn(tracked.cwd, {
      answers: [pick('generate'), typed('next'), yes, yes, typed('chore: add next'), yes],
      spawn: onGenerate(tracked.cwd, { created: ['next.ts'] }),
    })
    expect(pushed.text).toContain('Pushed.')
    expect(pushed.text).toContain('Wait for CI to pass')
    expect(pushed.text).not.toContain('only applies cleanly to an empty database')
    expect(gitCommands().some((args) => args[0] === 'push' && args.length === 1)).toBe(true)

    const fresh = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      files: { 'src/migrations/old.ts': 'export {}\n' },
    })
    const upstream = await runIn(fresh.cwd, {
      answers: [pick('generate'), typed('next'), yes, yes, typed('chore: add next'), yes],
      spawn: onGenerate(fresh.cwd, { created: ['next.ts'] }),
    })
    expect(gitCommands().some((args) => args.join(' ') === 'push -u origin HEAD')).toBe(true)
    expect(upstream.text).toContain('Pushed.')

    const broken = await payloadRepo({ 'src/migrations/old.ts': 'export {}\n' })
    const failed = await runIn(broken.cwd, {
      answers: [
        pick('generate'),
        typed('next'),
        yes,
        yes,
        typed('chore: add next'),
        {
          value: true,
          sideEffect: () =>
            git(broken.cwd, ['remote', 'set-url', 'origin', '/tmp/sandpiper-missing-origin']),
        },
      ],
      spawn: onGenerate(broken.cwd, { created: ['next.ts'] }),
    })
    expect(failed.text).toContain('Push failed.')
    expect(failed.text).toContain('Wait for CI to pass')
  })

  it('halts when git commit cannot identify the author', async () => {
    const { cwd } = await payloadRepo()
    git(cwd, ['config', '--unset', 'user.name'])
    git(cwd, ['config', '--unset', 'user.email'])
    const result = await runIn(cwd, {
      env: {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: '',
        GIT_AUTHOR_EMAIL: '',
        GIT_COMMITTER_NAME: '',
        GIT_COMMITTER_EMAIL: '',
      },
      answers: [pick('generate'), yes, typed('initial'), yes, yes, typed('chore: migrations')],
      spawn: onGenerate(cwd, { created: ['initial.ts'] }),
    })
    expect(result.text).toMatch(/ident|user\.name|user\.email|Author/i)
    expect(result.text).not.toContain('Wait for CI to pass')
    expectExit(result, 1)
  })
})
