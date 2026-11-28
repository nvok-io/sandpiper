import { describe, expect, it } from 'vitest'

import {
  maskUri,
  poolerWarning,
  publicHost,
  redactUrls,
  sanitizeDisplay,
  stripAnsi,
} from '../src/mask.ts'
import { SECRET_URL } from './support/harness.ts'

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

describe('poolerWarning', () => {
  it('warns for a pooled host and leaves the URL unchanged', () => {
    const pooled = 'postgresql://user:secret@db.example-pooler.com/app'
    expect(poolerWarning(pooled)).toMatch(/postgresql:\/\/db\.example-pooler\.com\/app/)
    expect(poolerWarning(pooled)).not.toMatch(/user:secret/)
    expect(poolerWarning('postgresql://user:secret@pooler.db.example/app')).toMatch(
      /pooler\.db\.example/,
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
  })
})
