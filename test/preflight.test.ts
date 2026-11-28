import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { addedFiles, commitHasPath, fetchBaseBranch, hasCommit, mergeBase } from '../src/git.ts'
import { STAGING_SCHEMA } from './support/fixtures.ts'
import {
  askedMessages,
  commitFile,
  expectExit,
  git,
  makeGitProject,
  makeProject,
  pick,
  runIn,
  trackFeature,
  typed,
} from './support/harness.ts'

const migration = 'export {}\n'

describe('refuseDirtyTree', () => {
  it('halts a dirty migrations folder and a checkout git cannot read', async () => {
    const dirty = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      files: { '.env.schema': STAGING_SCHEMA, 'src/migrations/add_users.ts': migration },
    })
    writeFileSync(join(dirty.cwd, 'src/migrations/notes.txt'), 'dirty\n')
    const halted = await runIn(dirty.cwd, { answers: [pick('migrate')] })
    expect(halted.text).toContain(
      'src/migrations has uncommitted changes. Only apply migrations that are committed',
    )
    expectExit(halted, 1)

    const loose = await makeProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    const unreadable = await runIn(loose, { answers: [pick('migrate')] })
    expect(unreadable.text).toContain(
      'Could not check whether the migrations folder has uncommitted changes.',
    )
    expectExit(unreadable, 1)
  })

  it('warns when there is no upstream and when commits are not pushed, then says the folder is committed', async () => {
    const fresh = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      files: { '.env.schema': STAGING_SCHEMA, 'src/migrations/add_users.ts': migration },
    })
    const missing = await runIn(fresh.cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: () => ({ status: 129 }),
    })
    expect(missing.text).toContain('This branch has no upstream, so migrations in src/migrations')
    expect(missing.text).toContain('src/migrations is committed.')

    const tracked = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      files: { '.env.schema': STAGING_SCHEMA, 'src/migrations/add_users.ts': migration },
    })
    trackFeature(tracked.cwd)
    await commitFile(tracked.cwd, 'src/migrations/next.ts', migration)
    const unpushed = await runIn(tracked.cwd, {
      answers: [pick('migrate'), pick('0')],
      spawn: () => ({ status: 129 }),
    })
    expect(unpushed.text).toContain(
      'Some migrations in src/migrations are committed but not pushed.',
    )
    expect(unpushed.text).toContain('src/migrations is committed.')
  })

  it('checks every default folder when a script matches several tools, and honors migrationsDir', async () => {
    const many = await makeGitProject({
      scripts: { migrate: 'echo migrate' },
      dependencies: {
        payload: '1.0.0',
        prisma: '7.1.0',
        supabase: '1.0.0',
        'drizzle-kit': '1.0.0',
      },
      installed: {
        payload: null,
        prisma: '{"name":"prisma","version":"7.1.0"}\n',
        supabase: null,
        'drizzle-kit': null,
      },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    trackFeature(many.cwd)
    const result = await runIn(many.cwd, { answers: [pick('migrate'), pick('0'), typed('nope')] })
    expect(result.text).toContain('drizzle.config, which is not loaded')
    expect(result.text).toContain('The migrations folders are committed.')
    expect(askedMessages()).toContain(
      'Take a backup or snapshot first if this database matters. Type Staging to apply migrations (anything else cancels):',
    )

    const custom = await makeGitProject({
      dependencies: { payload: '1.0.0' },
      installed: { payload: null },
      sandpiper: { migrationsDir: 'db/migrations' },
      files: {
        '.env.schema': STAGING_SCHEMA,
        'src/migrations/notes.txt': 'ignored\n',
        'db/migrations/keep.ts': migration,
      },
    })
    writeFileSync(join(custom.cwd, 'db/migrations/notes.txt'), 'dirty\n')
    const halted = await runIn(custom.cwd, { answers: [pick('migrate')] })
    expect(halted.text).toContain('db/migrations has uncommitted changes')
  })

  it('warns about drizzle and does not invent a folder when that is the only tool', async () => {
    const repo = await makeGitProject({
      dependencies: { 'drizzle-kit': '1.0.0' },
      installed: { 'drizzle-kit': null },
      files: { '.env.schema': STAGING_SCHEMA },
    })
    const result = await runIn(repo.cwd, { answers: [pick('migrate'), pick('0'), typed('nope')] })
    expect(result.text).toContain('drizzle.config, which is not loaded')
    expect(result.text).not.toContain('src/migrations is committed.')
    expect(result.text).not.toContain('The migrations folders are committed.')
  })
})

describe('git revisions', () => {
  it('fetches a configured base, then staging, then the remote default', async () => {
    const repo = await makeGitProject()
    expect(fetchBaseBranch(repo.cwd, 'origin', 'staging')).toEqual({ ok: true, branch: 'staging' })
    expect(fetchBaseBranch(repo.cwd, 'origin', null)).toEqual({ ok: true, branch: 'staging' })

    const mainOnly = await makeGitProject({ staging: false })
    expect(fetchBaseBranch(mainOnly.cwd, 'origin', null)).toEqual({ ok: true, branch: 'main' })
    expect(fetchBaseBranch(mainOnly.cwd, 'origin', 'missing')).toEqual({
      ok: false,
      message: 'Could not fetch origin/missing.',
    })
  })

  it('fails closed on an unsafe remote, branch, or revision', async () => {
    const repo = await makeGitProject()
    expect(fetchBaseBranch(repo.cwd, '-origin', null)).toEqual({
      ok: false,
      message: 'The configured git remote is not usable.',
    })
    expect(fetchBaseBranch(repo.cwd, 'origin', 'foo..bar')).toEqual({
      ok: false,
      message: 'The configured base branch is not usable.',
    })
    expect(mergeBase(repo.cwd, 'origin', 'foo..bar')).toBeNull()
    expect(hasCommit(repo.cwd, 'HEAD;rm')).toBe(false)
    expect(commitHasPath(repo.cwd, 'not-a-sha', 'README.md')).toBe(false)
    expect(addedFiles(repo.cwd, 'abc', 'src')).toBeNull()
    expect(commitHasPath(repo.cwd, 'a'.repeat(40), '../README.md')).toBe(false)

    const sha = git(repo.cwd, ['rev-parse', 'HEAD']).trim()
    expect(hasCommit(repo.cwd, sha)).toBe(true)
    expect(commitHasPath(repo.cwd, sha, 'README.md')).toBe(true)
    const base = mergeBase(repo.cwd, 'origin', 'staging')
    expect(base).toMatch(/^[0-9a-f]{40}$/)
    expect(addedFiles(repo.cwd, base ?? '', '.')).toEqual(expect.any(Array))
  })
})
