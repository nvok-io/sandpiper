// A database URL is never printed. Callers show this form: scheme, host, port, and
// database name. Userinfo and query strings stay off the terminal.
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

// Scheme, host, port, and database name. Shown only when that string is not the
// resolved URL, so a value with nothing to strip is never written to the terminal.
export function revealableHost(url: string, masked = maskUri(url)): string | null {
  if (!masked || masked === '(unparseable URI)' || masked === url) return null
  if (url.length > 0 && masked.includes(url)) return null
  return masked
}

export function connectionLine(dbEnvVar: string, url: string, key: string): string {
  const host = revealableHost(url)
  if (host) return `${dbEnvVar} = ${host} (from ${key})`
  return `${dbEnvVar} (from ${key})`
}

export function statusClosing(label: string, url: string): string {
  const host = revealableHost(url)
  if (host) return `That was ${label} at ${host}.`
  return `That was ${label}.`
}

const HIDDEN_HOST = '(not shown)'

export function loggedHost(url: string): string {
  return revealableHost(url) ?? HIDDEN_HOST
}

// The check is the host, not the variable name. A pooled host stored under an
// _UNPOOLED name still warns. The URL that was selected does not change.
export function poolerWarning(uri: string): string | null {
  if (uri.startsWith('file:')) return null
  let hostname = ''
  try {
    hostname = new URL(uri).hostname
  } catch {
    return null
  }
  if (!/-pooler\b|pooler\./i.test(hostname)) return null
  const host = revealableHost(uri)
  if (!host) {
    return 'The selected URL looks like a pooled connection. Migrations should use the unpooled URL.'
  }
  return `${host} looks like a pooled connection. Migrations should use the unpooled URL.`
}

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

export function redactUrls(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, (match) => {
      const trimmed = match.replace(/[),.;]+$/g, '')
      const suffix = match.slice(trimmed.length)
      if (/^op:\/\//i.test(trimmed) || /^file:/i.test(trimmed)) {
        return `${sanitizeDisplay(trimmed, 180)}${suffix}`
      }
      return `${maskUri(trimmed)}${suffix}`
    })
    .replace(/[^\s:/]+:[^@\s/]+@[^\s/]+/g, '[redacted]')
}

const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

export function stripAnsi(text: string): string {
  return text.replace(ANSI_COLOR, '')
}

export function publicHost(host: string): string {
  const clean = sanitizeDisplay(host, 200)
  // `(not shown)` is the apply-log placeholder for a URL that cannot be masked.
  // The space would otherwise fail the host check below and become `(unparseable URI)`.
  if (clean === HIDDEN_HOST) return HIDDEN_HOST
  if (!clean || clean.includes('@') || /\s/.test(clean)) return '(unparseable URI)'
  return clean
}
