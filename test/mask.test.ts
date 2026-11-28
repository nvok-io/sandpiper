import { describe, expect, it } from 'vitest'

import {
  connectionLine,
  loggedHost,
  maskUri,
  poolerWarning,
  publicHost,
  redactUrls,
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

describe('connection lines', () => {
  it('names the variable and the target and does not print a host', () => {
    expect(connectionLine('DATABASE_URL', 'DATABASE_URL_STAGING_UNPOOLED')).toBe(
      'DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)',
    )
    expect(statusClosing('Staging')).toBe('That was Staging.')
    expect(loggedHost()).toBe('(not shown)')
    expect(connectionLine('DATABASE_URL', 'DATABASE_URL_STAGING_UNPOOLED')).not.toContain(
      SECRET_URL,
    )
    expect(connectionLine('DATABASE_URL', 'DATABASE_URL_STAGING_UNPOOLED')).not.toContain(
      MASKED_URL,
    )
  })
})

describe('poolerWarning', () => {
  it('warns for a pooled host and does not print it', () => {
    const pooled = 'postgresql://user:secret@db.example-pooler.com/app'
    const warning =
      'The selected URL looks like a pooled connection. Migrations should use the unpooled URL.'
    expect(poolerWarning(pooled)).toBe(warning)
    expect(poolerWarning('postgresql://user:secret@pooler.db.example/app')).toBe(warning)
    expect(poolerWarning('postgresql://db.example-pooler.com/app')).toBe(warning)
    expect(poolerWarning(pooled)).not.toMatch(/user:secret|db\.example/)
  })

  it('does not warn for a file URI or an unparseable URI', () => {
    expect(poolerWarning('file:./dev.db')).toBeNull()
    expect(poolerWarning('postgresql://%zz')).toBeNull()
    expect(poolerWarning(SECRET_URL)).toBeNull()
  })
})

describe('redaction helpers', () => {
  it('redacts URLs in free text and keeps op and file references readable', () => {
    const text = redactUrls(`failed ${SECRET_URL} and op://vault/item/password and file:./dev.db`)
    expect(text).toContain('[redacted]')
    expect(text).not.toContain('user:secret')
    expect(text).not.toContain('db.example')
    expect(text).toContain('op://vault/item/password')
    expect(text).toContain('file:./dev.db')
  })

  it('strips ANSI and control characters', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red')
    expect(sanitizeDisplay(' a\u0000b ', 10)).toBe('ab')
    expect(publicHost('db.example')).toBe('db.example')
    expect(publicHost('user@db.example')).toBe('(unparseable URI)')
    expect(publicHost(loggedHost())).toBe('(not shown)')
  })
})
