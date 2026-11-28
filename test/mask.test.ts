import { describe, expect, it } from 'vitest'

import {
  connectionLine,
  loggedHost,
  maskUri,
  poolerWarning,
  publicHost,
  redactUrls,
  revealableHost,
  sanitizeDisplay,
  statusClosing,
  stripAnsi,
} from '../src/mask.ts'
import { MASKED_URL, SECRET_URL } from './support/harness.ts'

describe('maskUri', () => {
  it('shows a file URI as-is', () => {
    expect(maskUri('file:./dev.db')).toBe('file:./dev.db')
  })

  it('keeps scheme, host, port, and database, and drops userinfo', () => {
    expect(maskUri(SECRET_URL)).toBe('postgresql://db.example/app')
    expect(maskUri('postgresql://user:secret@db.example:5432/app')).toBe(
      'postgresql://db.example:5432/app',
    )
  })

  it('replaces an unparseable URI', () => {
    expect(maskUri('postgresql://[')).toBe('(unparseable URI)')
  })
})

describe('revealableHost', () => {
  const bare = 'postgresql://db.example/app'

  it('keeps a masked host only when it is not the resolved URL', () => {
    expect(revealableHost(SECRET_URL)).toBe(MASKED_URL)
    expect(revealableHost(bare)).toBeNull()
    expect(revealableHost('postgresql://[')).toBeNull()
    expect(revealableHost('file:./dev.db')).toBeNull()
    expect(revealableHost('secret', 'seen secret here')).toBeNull()
    expect(revealableHost('', 'postgresql://db.example/app')).toBe('postgresql://db.example/app')
    expect(connectionLine('DATABASE_URL', SECRET_URL, 'DATABASE_URL_STAGING_UNPOOLED')).toBe(
      `DATABASE_URL = ${MASKED_URL} (from DATABASE_URL_STAGING_UNPOOLED)`,
    )
    expect(connectionLine('DATABASE_URL', bare, 'DATABASE_URL_STAGING_UNPOOLED')).toBe(
      'DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)',
    )
    expect(statusClosing('Staging', SECRET_URL)).toBe(`That was Staging at ${MASKED_URL}.`)
    expect(statusClosing('Staging', bare)).toBe('That was Staging.')
    expect(loggedHost(SECRET_URL)).toBe(MASKED_URL)
    expect(loggedHost(bare)).toBe('(not shown)')
  })
})

describe('poolerWarning', () => {
  it('warns for a pooled host and leaves the URL unchanged', () => {
    const pooled = 'postgresql://user:secret@db.example-pooler.com/app'
    expect(poolerWarning(pooled)).toMatch(/postgresql:\/\/db\.example-pooler\.com\/app/)
    expect(poolerWarning(pooled)).not.toMatch(/user:secret/)
    expect(poolerWarning('postgresql://user:secret@pooler.db.example/app')).toMatch(
      /pooler\.db\.example/,
    )
  })

  it('warns without printing a pooled URL that masking does not change', () => {
    expect(poolerWarning('postgresql://db.example-pooler.com/app')).toBe(
      'The selected URL looks like a pooled connection. Migrations should use the unpooled URL.',
    )
  })

  it('does not warn for a file URI or an unparseable URI', () => {
    expect(poolerWarning('file:./dev.db')).toBeNull()
    expect(poolerWarning('postgresql://%zz')).toBeNull()
    expect(poolerWarning(SECRET_URL)).toBeNull()
  })
})

describe('redaction helpers', () => {
  it('masks URLs in free text and keeps op and file references readable', () => {
    const text = redactUrls(`failed ${SECRET_URL} and op://vault/item/password and file:./dev.db`)
    expect(text).toContain('postgresql://db.example/app')
    expect(text).not.toContain('user:secret')
    expect(text).toContain('op://vault/item/password')
    expect(text).toContain('file:./dev.db')
  })

  it('strips ANSI and control characters', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red')
    expect(sanitizeDisplay(' a\u0000b ', 10)).toBe('ab')
    expect(publicHost('db.example')).toBe('db.example')
    expect(publicHost('user@db.example')).toBe('(unparseable URI)')
    expect(publicHost(loggedHost('postgresql://db.example/app'))).toBe('(not shown)')
    expect(publicHost(loggedHost('file:./dev.db'))).toBe('(not shown)')
  })
})
