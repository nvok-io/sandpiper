export type BuiltCommand = {
  argv: string[]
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
  url: string
}

const DRIZZLE_STATUS_WARNING =
  'Drizzle has no database status command. This checks migration files for conflicts and does not query the database.'

const SUPABASE_SCRIPT_WARNING =
  'This script is not passed the selected URL. The Supabase CLI reads --remote, not DATABASE_URL, so the script uses whatever target it already has.'

const NO_COMMAND =
  'No db:migrate or migrate script found, and no supported tool (Prisma, Drizzle, Payload, or Supabase) was detected.'

/**
 * Builds the argv for Status or Migrate. A `db:migrate` or `migrate` script runs through the
 * package manager with nothing appended. Without one, the tool's default command runs the installed
 * binary and, where the tool reads one, passes the URL as a flag (`--db`, `--url`, or `--remote=`).
 * When the project has varlock, the argv is wrapped in `varlock run` unless the script already
 * names varlock or the child is the Payload CLI, which loads varlock itself. Status never runs a
 * script whose text is `payload migrate`. It runs `payload migrate:status` instead.
 *
 * `warnings` holds sentences to print before the command runs. Throws when there is no script and
 * no tool, or when the Prisma CLI version cannot be read.
 *
 * `payloadVercelPostgres` does not change argv. The caller sets DATABASE_URL, and for a Payload
 * child also DATABASE_URI and (when that flag is set) POSTGRES_URL, including when the child is a
 * user script. The command line is not returned for display. Never print `argv`, because a default
 * command carries the URL.
 */
export function buildCommand(input: BuildCommandInput): BuiltCommand {
  const warnings: string[] = []
  const effective = withoutPayloadApplyOnStatus(input)

  if (effective.script && supabaseScriptNeedsWarning(effective)) {
    warnings.push(SUPABASE_SCRIPT_WARNING)
  }

  const command = effective.script
    ? scriptArgv(effective, effective.script)
    : defaultArgv(effective, warnings)
  const argv = shouldWrapVarlock(effective)
    ? wrapVarlock(effective.packageManager, effective.yarnMajor, command)
    : command

  return { argv, warnings }
}

// Status must not apply migrations. A db:migrate or migrate script whose text is
// `payload migrate` is the apply command, so Status runs migrate:status instead
// and leaves the script text alone for Migrate.
function withoutPayloadApplyOnStatus(input: BuildCommandInput): BuildCommandInput {
  if (
    input.action !== 'status' ||
    input.script === null ||
    !isPayloadApplyCommand(input.script.command)
  ) {
    return input
  }
  return { ...input, script: null, tool: 'payload' }
}

// A script that already names varlock is left alone. Payload loads varlock itself, so
// the default Payload command and a user script that invokes the payload CLI are not
// wrapped again. Other user scripts that do not mention varlock, and Prisma, Drizzle,
// and Supabase defaults, stay wrapped.
function shouldWrapVarlock(input: BuildCommandInput): boolean {
  if (!input.hasVarlock) return false
  if (input.script?.command.includes('varlock')) return false
  // Payload's migrate path loads varlock itself. An outer `varlock run` sets
  // `__VARLOCK_ENV`, Payload then calls loadEnvConfig again on a parent directory,
  // and @varlock/nextjs-integration throws "root directory changed".
  if (input.script === null && input.tool === 'payload') return false
  if (input.script && invokesPayload(input.script.command)) return false
  return true
}

// A script invokes the Payload CLI when `payload` is its own argument, including
// `pnpm --silent payload migrate`. Package names such as `@payloadcms/db-postgres`
// do not count.
function invokesPayload(command: string): boolean {
  return /(?:^|[^\w@-])payload(?=$|[^\w-])/.test(command)
}

/**
 * Reports whether a script runs Payload's apply command. That is the Payload CLI whose subcommand
 * is `migrate`, not `migrate:status` or `migrate:create`. Flags may sit between the binary and that
 * subcommand, including a flag that takes the next token as its value. Status uses it so that it
 * never applies through a project script.
 */
export function isPayloadApplyCommand(command: string): boolean {
  if (typeof command !== 'string') return false
  const tokens = command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (!isPayloadBinary(token)) continue
    if (nextPayloadArgument(tokens, index + 1) === 'migrate') return true
  }
  return false
}

/**
 * Reports whether the child process will be the Payload CLI: a script that invokes `payload` as its
 * own argument, or no script with Payload as the tool. A package name such as
 * `@payloadcms/db-postgres` in a script does not count. The caller then also sets DATABASE_URI, and
 * POSTGRES_URL for Vercel Postgres, on the child.
 */
export function spawnsPayload(script: { command: string } | null, tool: ToolId | null): boolean {
  if (script && invokesPayload(script.command)) return true
  return script === null && tool === 'payload'
}

function isPayloadBinary(token: string): boolean {
  return /(?:^|[^\w@-])payload$/.test(token)
}

function nextPayloadArgument(tokens: readonly string[], start: number): string | null {
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') continue
    if (token.startsWith('-')) {
      index += flagValueSpan(tokens, index)
      continue
    }
    return token
  }
  return null
}

// `--flag=value` already holds its value. A following token is that value when
// it is not another flag and not the migrate subcommand, so `--disable-transpile
// migrate` still sees `migrate`. Skipping the value keeps `payload --config
// ./payload.config.ts migrate` from being treated as a different command.
function flagValueSpan(tokens: readonly string[], flagIndex: number): number {
  const flag = tokens[flagIndex]!
  if (flag.includes('=')) return 0
  const next = tokens[flagIndex + 1]
  if (next === undefined || next.startsWith('-')) return 0
  if (next === 'migrate' || next.startsWith('migrate:')) return 0
  return 1
}

function supabaseScriptNeedsWarning(input: BuildCommandInput): boolean {
  const command = input.script?.command ?? ''
  return input.tool === 'supabase' || input.supabasePackage || command.includes('supabase')
}

function scriptArgv(input: BuildCommandInput, script: MigrateScript): string[] {
  return runScript(input.packageManager, input.yarnMajor, script.name, [])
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
  return invokePayload(input.packageManager, input.yarnMajor, input.payloadScript, [argument])
}

/**
 * Builds the argv that runs a package.json script through the project's package manager, passing
 * `args` on to the script. Runners that echo the script body get their silent flag, so the command
 * line never reaches the terminal.
 */
export function invokeScript(
  packageManager: PackageManager,
  yarnMajor: YarnMajor,
  script: string,
  args: string[] = [],
): string[] {
  return runScript(packageManager, yarnMajor, script, args)
}

/**
 * Builds the argv that runs the Payload CLI with `args`. When the project has a non-blank `payload`
 * script, that script runs, so its own flags and setup apply. Otherwise the project's installed
 * `payload` binary runs through the package manager.
 */
export function invokePayload(
  packageManager: PackageManager,
  yarnMajor: YarnMajor,
  payloadScript: string | null,
  args: string[],
): string[] {
  if (payloadScript !== null && payloadScript.trim() !== '') {
    return runScript(packageManager, yarnMajor, 'payload', args)
  }
  return runBinary(packageManager, yarnMajor, 'payload', args)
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

function runScript(
  packageManager: PackageManager,
  yarnMajor: YarnMajor,
  script: string,
  args: string[],
): string[] {
  switch (packageManager) {
    case 'pnpm':
      // `pnpm run` prints `$ <script body>` on stderr. `--silent` drops that line and
      // still inherits the child's stdout and stderr. `pnpm exec` does not print it.
      // pnpm hands the script every argument after its name, and a `--` there would reach
      // the script as a literal argument. Payload reads everything after `--` as a
      // positional, so `migrate:create -- --skip-empty` names the migration `--skip-empty`.
      return ['pnpm', 'run', '--silent', script, ...args]
    case 'npm':
      // npm prints `> <name>` and `> <script body>` on stdout. `--silent` drops those
      // lines. `npm exec` does not print them. npm needs the `--` to stop reading its own
      // flags, and removes it before the script sees the arguments.
      return args.length > 0
        ? ['npm', 'run', '--silent', script, '--', ...args]
        : ['npm', 'run', '--silent', script]
    case 'yarn':
      // Yarn 1 prints the command on stdout. Yarn 2+ does not, and rejects `--silent`.
      return yarnArgv(yarnMajor, args.length > 0 ? [script, ...args] : ['run', script])
    case 'bun':
      // `bun run` prints `$ <script body>` on stderr. `bunx` does not, and `bunx --silent`
      // means "hide install logs", so it is not used for a binary.
      return ['bun', 'run', '--silent', script, ...args]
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
      return yarnArgv(yarnMajor, ['run', bin, ...args])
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
      return yarnArgv(yarnMajor, ['run', 'varlock', 'run', '--', ...command])
    case 'bun':
      return ['bunx', 'varlock', 'run', '--', ...command]
  }
}

// Yarn 1 writes `yarn run v…`, `$ <command>`, and `Done in …` to stdout. `--silent` hides
// those lines and leaves the child's stdout and stderr. Yarn 2+ prints none of them, and a
// top-level `--silent` is a syntax error, so that CLI is left unchanged.
function yarnArgv(yarnMajor: YarnMajor, args: string[]): string[] {
  if (yarnMajor === 2) return ['yarn', ...args]
  return ['yarn', '--silent', ...args]
}

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`)
}
