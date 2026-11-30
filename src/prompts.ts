import chalk from 'chalk'
import inquirer from 'inquirer'
import ora from 'ora'

import { FlowStop } from './errors.ts'

export const PHRASES = {
  reviewed: 'reviewed',
  others: 'apply all',
  mergeGate: 'skip merge check',
  unchecked: 'unchecked',
} as const

/** Prints a warning line in yellow with ora's warning symbol. */
export function warn(message: string): void {
  ora().warn(chalk.yellowBright(message))
}

/** Prints a success line with ora's check mark. */
export function ok(message: string): void {
  ora().succeed(message)
}

/** Prints an indented line of plain text. */
export function info(message: string): void {
  console.log(`  ${message}`)
}

/**
 * Stops the flow as a cancellation by throwing a `FlowStop` with exit code 0. `run` prints the
 * message and exits 0.
 */
export function cancel(message = 'Cancelled.'): never {
  throw new FlowStop(message, 0)
}

/**
 * Stops the flow as a refusal by throwing a `FlowStop`. `run` prints the message in red and sets
 * the exit code, 1 unless a child's status is passed. An empty message prints nothing, for when the
 * reason is already on screen.
 */
export function halt(message: string, exitCode = 1): never {
  throw new FlowStop(message, exitCode)
}

/** Asks a yes or no question. The default is No unless `defaultValue` is true. */
export async function confirm(message: string, defaultValue = false): Promise<boolean> {
  const answer = await inquirer.prompt<{ value: boolean }>([
    { type: 'confirm', name: 'value', message, default: defaultValue },
  ])
  return answer.value
}

/** Asks for a line of text and returns it trimmed. */
export async function promptInput(message: string, defaultValue?: string): Promise<string> {
  const answer = await inquirer.prompt<{ value: string }>([
    {
      type: 'input',
      name: 'value',
      message,
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    },
  ])
  return answer.value.trim()
}

/**
 * Prints `lead` when given, then asks the person to type `expected`. Returns true only for an exact
 * match. Anything else, a blank answer included, returns false so the caller can cancel.
 */
export async function typeToContinue(expected: string, lead?: string): Promise<boolean> {
  if (lead) console.log(lead)
  const answer = await promptInput(`Type ${expected} to continue (anything else cancels):`)
  return answer === expected
}

/** Shows a single-choice menu and returns the chosen value. `defaultValue` preselects a choice. */
export async function selectOne<T extends string>(
  message: string,
  choices: readonly { name: string; value: T }[],
  defaultValue?: T,
): Promise<T> {
  const answer = await inquirer.prompt<{ value: T }>([
    {
      type: 'select',
      name: 'value',
      message,
      choices: choices.map((choice) => ({ name: choice.name, value: choice.value })),
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    },
  ])
  return answer.value as T
}
