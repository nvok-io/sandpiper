import { Command } from 'commander'

import pkg from '../package.json' with { type: 'json' }
import { run } from './run.ts'

const HELP_AFTER = [
  '',
  'Runs an interactive flow in the current Node.js project. Sandpiper asks whether to',
  'check status or apply migrations (default: status), then which available environment',
  'to use. Migrate against production asks for confirmation and defaults to no.',
  '',
  'Detects Prisma, Drizzle, Payload, and the Supabase CLI. Reads',
  'DATABASE_URL_STAGING_UNPOOLED, DATABASE_URL_STAGING,',
  'DATABASE_URL_PRODUCTION_UNPOOLED, and DATABASE_URL_PRODUCTION.',
  '',
].join('\n')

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
