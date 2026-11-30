import { Command } from 'commander'

import pkg from '../package.json' with { type: 'json' }
import { run } from './run.ts'

const HELP_AFTER = [
  '',
  'Runs an interactive flow in the current Node.js project. Sandpiper asks whether to',
  'check status, apply migrations, or generate a Payload migration (default: status),',
  "then which database to use. Migrate asks you to type that database's name.",
  'Migrate against production also asks for confirmation and defaults to no.',
  '',
  'Detects Prisma, Drizzle, Payload, and the Supabase CLI. Targets come from',
  'DATABASE_URL_<TARGET>_UNPOOLED (or the bare name when that is unset) in the',
  'environment or in .env.schema. A blank schema value is read from an env file',
  'only after you pick that target. An op:// reference is resolved the same way.',
  'Optional overrides live in package.json under "sandpiper".',
  '',
  'Generate does not use a database. Its SQL review matches line patterns: it does',
  'not parse SQL and it does not read the down function.',
  '',
  'The database URL is never printed. The command line is never printed.',
  '',
].join('\n')

/**
 * Builds the Commander program. It accepts only `--help` and `--version`, which need neither a TTY
 * nor a package.json. Every other run calls `run`, the interactive flow.
 */
export function createProgram(): Command {
  const program = new Command()

  program
    .name('sandpiper')
    .description(pkg.description)
    .version(pkg.version, '-v, --version', 'Print the sandpiper version')
    .showHelpAfterError()
    .addHelpText('after', HELP_AFTER)
    .action(() => run())

  return program
}
