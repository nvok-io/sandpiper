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

export function warn(message: string): void {
  ora().warn(chalk.yellowBright(message))
}

export function ok(message: string): void {
  ora().succeed(message)
}

export function info(message: string): void {
  console.log(`  ${message}`)
}

export function cancel(message = 'Cancelled.'): never {
  throw new FlowStop(message, 0)
}

export function halt(message: string, exitCode = 1): never {
  throw new FlowStop(message, exitCode)
}

export async function confirm(message: string, defaultValue = false): Promise<boolean> {
  const answer = await inquirer.prompt<{ value: boolean }>([
    { type: 'confirm', name: 'value', message, default: defaultValue },
  ])
  return answer.value
}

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

export async function typeToContinue(expected: string, lead?: string): Promise<boolean> {
  if (lead) console.log(lead)
  const answer = await promptInput(`Type ${expected} to continue (anything else cancels):`)
  return answer === expected
}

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
