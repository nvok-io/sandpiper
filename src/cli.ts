import chalk from 'chalk'
import { Command } from 'commander'
import inquirer from 'inquirer'
import ora from 'ora'

import pkg from '../package.json' with { type: 'json' }

export function createProgram(): Command {
  const program = new Command()

  program
    .name('sandpiper')
    .description(pkg.description)
    .version(pkg.version, '-v, --version', 'Print the sandpiper version')
    .showHelpAfterError()
    .action(() => runPlaceholder(program))

  return program
}

// Stands in for the migration flow until it exists. It deliberately touches chalk, ora and
// inquirer so the built bundle is exercised end to end with the whole CLI UX stack.
async function runPlaceholder(program: Command): Promise<void> {
  console.log(`${chalk.bold.cyan(program.name())} ${chalk.dim(`v${pkg.version}`)}`)
  ora().info('The migration flow is not implemented yet.')

  if (!process.stdin.isTTY || !process.stdout.isTTY) return

  const { showHelp } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'showHelp',
      message: 'Show the available commands and options?',
      default: true,
    },
  ])

  if (showHelp) program.outputHelp()
}
