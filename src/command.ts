export type BuiltCommand = {
  argv: string[]
  display: string
  warnings: string[]
}

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'
type YarnMajor = 1 | 2 | null
type ToolId = 'prisma' | 'drizzle' | 'payload' | 'supabase'
type Action = 'status' | 'migrate'
type MigrateScript = { name: 'db:migrate' | 'migrate'; command: string }

type BuildCommandInput = {
  packageManager: PackageManager
  yarnMajor: YarnMajor
  script: MigrateScript | null
  tool: ToolId | null
  prismaMajor: number | null
  hasVarlock: boolean
  payloadScript: string | null
  payloadVercelPostgres: boolean
  supabasePackage: boolean
  action: Action
  environmentName: 'staging' | 'production'
  sourceName:
    | 'DATABASE_URL_STAGING_UNPOOLED'
    | 'DATABASE_URL_STAGING'
    | 'DATABASE_URL_PRODUCTION_UNPOOLED'
    | 'DATABASE_URL_PRODUCTION'
  url: string
}

const DRIZZLE_STATUS_WARNING =
  'Drizzle has no database status command. This checks migration files for conflicts and does not query the database.'

const SUPABASE_SCRIPT_WARNING =
  'This script is not passed the selected URL. The Supabase CLI reads --remote, not DATABASE_URL, so the script uses whatever target it already has.'

const NO_COMMAND =
  'No db:migrate or migrate script found, and no supported tool (Prisma, Drizzle, Payload, or Supabase) was detected.'

// `environmentName` names the target in the caller's info line. `payloadVercelPostgres`
// does not change argv: the caller sets DATABASE_URL, and for Payload also DATABASE_URI
// and (when that flag is set) POSTGRES_URL, on the env passed to executeCommand.
export function buildCommand(input: BuildCommandInput): BuiltCommand {
  const warnings: string[] = []

  if (input.script && supabaseScriptNeedsWarning(input)) {
    warnings.push(SUPABASE_SCRIPT_WARNING)
  }

  const command = input.script ? scriptArgv(input, input.script) : defaultArgv(input, warnings)
  const argv = shouldWrapVarlock(input)
    ? wrapVarlock(input.packageManager, input.yarnMajor, command)
    : command

  return {
    argv,
    display: displayLine(argv, input.url, input.sourceName),
    warnings,
  }
}

// A script that already names varlock is left alone. Payload's native migrate command
// runs varlock itself when the project depends on it, so the default Payload command
// (no db:migrate or migrate script) is not wrapped again. User scripts that do not
// mention varlock, and Prisma, Drizzle, and Supabase defaults, stay wrapped.
function shouldWrapVarlock(input: BuildCommandInput): boolean {
  if (!input.hasVarlock) return false
  if (input.script?.command.includes('varlock')) return false
  if (input.script === null && input.tool === 'payload') return false
  return true
}

function supabaseScriptNeedsWarning(input: BuildCommandInput): boolean {
  const command = input.script?.command ?? ''
  return input.tool === 'supabase' || input.supabasePackage || command.includes('supabase')
}

function scriptArgv(input: BuildCommandInput, script: MigrateScript): string[] {
  return runScript(input.packageManager, script.name, [])
}

function defaultArgv(input: BuildCommandInput, warnings: string[]): string[] {
  switch (input.tool) {
    case 'prisma':
      return runBinary(
        input.packageManager,
        input.yarnMajor,
        'prisma',
        prismaArgs(
          requirePrismaMajor(input.prismaMajor, input.packageManager),
          input.action,
          input.url,
        ),
      )
    case 'drizzle':
      if (input.action === 'status') warnings.push(DRIZZLE_STATUS_WARNING)
      return runBinary(
        input.packageManager,
        input.yarnMajor,
        'drizzle-kit',
        drizzleArgs(input.action, input.url),
      )
    case 'payload':
      return payloadArgv(input)
    case 'supabase':
      return supabaseArgv(input)
    case null:
      throw new Error(NO_COMMAND)
    default:
      return assertNever(input.tool)
  }
}

function requirePrismaMajor(major: number | null, packageManager: PackageManager): number {
  if (major === null || !Number.isInteger(major) || major < 0) {
    throw new Error(
      `Prisma was detected, but the prisma CLI version could not be read. Install dependencies with ${packageManager} and try again.`,
    )
  }
  return major
}

function prismaArgs(major: number, action: Action, url: string): string[] {
  if (major >= 8) {
    if (action === 'status') return ['migration', 'status', '--db', url]
    return ['db', 'migrate', '--db', url, '--no-advance-ref']
  }
  if (action === 'status') return ['migrate', 'status']
  return ['migrate', 'deploy']
}

function drizzleArgs(action: Action, url: string): string[] {
  if (action === 'status') return ['check']
  return ['migrate', '--url', url]
}

function payloadArgv(input: BuildCommandInput): string[] {
  const argument = input.action === 'status' ? 'migrate:status' : 'migrate'
  if (input.payloadScript !== null && input.payloadScript.trim() !== '') {
    return runScript(input.packageManager, 'payload', [argument])
  }
  return runBinary(input.packageManager, input.yarnMajor, 'payload', [argument])
}

function supabaseArgv(input: BuildCommandInput): string[] {
  const args =
    input.action === 'status'
      ? ['migration', 'list', `--remote=${input.url}`]
      : ['db', 'push', `--remote=${input.url}`, '--yes']
  if (input.supabasePackage) {
    return runBinary(input.packageManager, input.yarnMajor, 'supabase', args)
  }
  return ['supabase', ...args]
}

function runScript(packageManager: PackageManager, script: string, args: string[]): string[] {
  switch (packageManager) {
    case 'pnpm':
      return args.length > 0 ? ['pnpm', 'run', script, '--', ...args] : ['pnpm', 'run', script]
    case 'npm':
      return args.length > 0 ? ['npm', 'run', script, '--', ...args] : ['npm', 'run', script]
    case 'yarn':
      return args.length > 0 ? ['yarn', script, ...args] : ['yarn', 'run', script]
    case 'bun':
      return ['bun', 'run', script, ...args]
    default:
      return assertNever(packageManager)
  }
}

function runBinary(
  packageManager: PackageManager,
  yarnMajor: YarnMajor,
  bin: string,
  args: string[],
): string[] {
  switch (packageManager) {
    case 'pnpm':
      return ['pnpm', 'exec', '--', bin, ...args]
    case 'npm':
      return ['npm', 'exec', '--', bin, ...args]
    case 'yarn':
      if (yarnMajor === 2) return ['yarn', 'exec', '--', bin, ...args]
      return ['yarn', 'run', bin, ...args]
    case 'bun':
      return ['bunx', bin, ...args]
    default:
      return assertNever(packageManager)
  }
}

function wrapVarlock(
  packageManager: PackageManager,
  yarnMajor: YarnMajor,
  command: string[],
): string[] {
  switch (packageManager) {
    case 'pnpm':
      return ['pnpm', 'exec', '--', 'varlock', 'run', '--', ...command]
    case 'npm':
      return ['npm', 'exec', '--', 'varlock', 'run', '--', ...command]
    case 'yarn':
      if (yarnMajor === 2) return ['yarn', 'exec', '--', 'varlock', 'run', '--', ...command]
      return ['yarn', 'run', 'varlock', 'run', '--', ...command]
    case 'bun':
      return ['bunx', 'varlock', 'run', '--', ...command]
    default:
      return assertNever(packageManager)
  }
}

function displayLine(
  argv: readonly string[],
  url: string,
  sourceName: BuildCommandInput['sourceName'],
): string {
  const token = `$${sourceName}`
  const line = argv.map((arg) => redactArg(arg, url, token)).join(' ')
  if (url.includes('://') && url.length >= 8) return line.replaceAll(url, token)
  return line
}

function redactArg(arg: string, url: string, token: string): string {
  if (url.length === 0 || !arg.includes(url)) return arg
  const isWholeArgument = arg === url
  const isFlagValue = arg.endsWith(`=${url}`)
  const isUrl = url.includes('://') && url.length >= 8
  if (isWholeArgument || isFlagValue || isUrl) return arg.replaceAll(url, token)
  return arg
}

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`)
}
