/**
 * Reduces a URI to its scheme, host, port, and path, without the user, password, query, or
 * fragment. Returns `(unparseable URI)` when the URI does not parse. Kept for callers that compare
 * a URI without showing it. The terminal never prints this form, and it never prints the resolved
 * URL.
 */
export function maskUri(uri: string): string {
  if (uri.startsWith('file:')) return sanitizeDisplay(uri, 200)
  try {
    const url = new URL(uri)
    const pathname = url.pathname === '/' ? '' : url.pathname
    return sanitizeDisplay(`${url.protocol}//${url.host}${pathname}`, 200)
  } catch {
    return '(unparseable URI)'
  }
}

/**
 * Names the connection by variable only, as `DATABASE_URL (from DATABASE_URL_STAGING_UNPOOLED)`.
 * This and the target label are the only connection details the terminal shows.
 */
export function connectionLine(dbEnvVar: string, key: string): string {
  return `${dbEnvVar} (from ${key})`
}

/** Returns the line that closes Status by naming the target, as `That was Staging.` */
export function statusClosing(label: string): string {
  return `That was ${label}.`
}

const HIDDEN_HOST = '(not shown)'

/**
 * Returns `(not shown)`, the placeholder the migrate log writes where a host would go. The log
 * never carries a real host.
 */
export function loggedHost(): string {
  return HIDDEN_HOST
}

/**
 * Warns when the selected URL's host looks pooled (`-pooler` or `pooler.`), and returns `null`
 * otherwise. A `file:` or unparseable URI returns `null`. The check is the host, not the variable
 * name. A pooled host stored under an `_UNPOOLED` name still warns. The URL that was selected does
 * not change.
 */
export function poolerWarning(uri: string): string | null {
  if (uri.startsWith('file:')) return null
  let hostname = ''
  try {
    hostname = new URL(uri).hostname
  } catch {
    return null
  }
  if (!/-pooler\b|pooler\./i.test(hostname)) return null
  return 'The selected URL looks like a pooled connection. Migrations should use the unpooled URL.'
}

/**
 * Removes control characters, the escape character included, trims the result, and cuts it at `max`
 * characters followed by `...`. It does not redact URLs. Run `redactUrls` first on text that may
 * carry one.
 */
export function sanitizeDisplay(text: string, max = 240): string {
  let cleaned = ''
  for (const character of text) {
    const code = character.codePointAt(0)
    if (code === undefined || code < 32 || code === 127) continue
    cleaned += character
  }
  const trimmed = cleaned.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max)}...`
}

/**
 * Replaces every `scheme://` URL in the text with `[redacted]`, then any remaining
 * `user:password@host`. An `op://` reference and a `file:` URL are kept, sanitized. A trailing `)`,
 * `,`, `.`, or `;` stays outside the redaction.
 */
export function redactUrls(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, (match) => {
      const trimmed = match.replace(/[),.;]+$/g, '')
      const suffix = match.slice(trimmed.length)
      if (/^op:\/\//i.test(trimmed) || /^file:/i.test(trimmed)) {
        return `${sanitizeDisplay(trimmed, 180)}${suffix}`
      }
      return `[redacted]${suffix}`
    })
    .replace(/[^\s:/]+:[^@\s/]+@[^\s/]+/g, '[redacted]')
}

const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

/** Removes ANSI color codes so tool output can be parsed and matched as plain text. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_COLOR, '')
}

/**
 * Cleans a host for the migrate log. `(not shown)` passes through. An empty value, or one with `@`
 * or whitespace, becomes `(unparseable URI)` so credentials cannot reach the log.
 */
export function publicHost(host: string): string {
  const clean = sanitizeDisplay(host, 200)
  // `(not shown)` is the apply-log placeholder for a URL that cannot be masked.
  // The space would otherwise fail the host check below and become `(unparseable URI)`.
  if (clean === HIDDEN_HOST) return HIDDEN_HOST
  if (!clean || clean.includes('@') || /\s/.test(clean)) return '(unparseable URI)'
  return clean
}
