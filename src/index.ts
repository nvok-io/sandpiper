#!/usr/bin/env node
import chalk from 'chalk'

import { createProgram } from './cli.ts'

const SIGINT_EXIT_CODE = 130

try {
  await createProgram().parseAsync(process.argv)
} catch (error) {
  // inquirer rejects with ExitPromptError when the user presses Ctrl+C at a prompt.
  if (error instanceof Error && error.name === 'ExitPromptError') {
    process.exitCode = SIGINT_EXIT_CODE
  } else {
    console.error(chalk.red(error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
