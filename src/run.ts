import chalk from 'chalk'
import inquirer from 'inquirer'
import ora from 'ora'

import { buildCommand } from './command.ts'
import { EnvError, resolveEnvironments } from './env.ts'
import { executeCommand } from './execute.ts'
import { ProjectError, loadProject } from './project.ts'

import type { EnvironmentName, ResolvedEnvironment } from './env.ts'
import type { DetectedProject, ToolId } from './project.ts'

type Action = 'status' | 'migrate'

const NO_COMMAND =
  'No db:migrate or migrate script found, and no supported tool (Prisma, Drizzle, Payload, or Supabase) was detected.'

const TERMINAL_REQUIRED = 'Run sandpiper in a terminal.'

const TOOL_LABELS = {
  prisma: 'Prisma',
  drizzle: 'Drizzle',
  payload: 'Payload',
  supabase: 'Supabase CLI',
} as const satisfies Record<ToolId, string>

const ENVIRONMENT_LABELS = {
  staging: 'Staging',
  production: 'Production',
} as const satisfies Record<EnvironmentName, string>

export async function run(): Promise<void> {
  try {
    await runFlow()
  } catch (error) {
    // Ctrl+C is mapped to exit 130 by src/index.ts. Let that rejection through.
    if (error instanceof Error && error.name === 'ExitPromptError') throw error
    if (error instanceof ProjectError || error instanceof EnvError) {
      fail(error.message, error.exitCode)
      return
    }
    throw error
  }
}

async function runFlow(): Promise<void> {
  const project = await loadProject(process.cwd())
  warn(project.packageManagerWarning)

  // Known before any URL lookup or prompt. A project with nothing to run should not
  // continue into varlock or the environment prompt.
  if (!project.script && project.tools.length === 0) {
    fail(NO_COMMAND)
    return
  }

  const resolved = await resolveEnvironments({
    cwd: project.cwd,
    hasVarlock: project.hasVarlock,
    packageManager: project.packageManager,
    yarnMajor: project.yarnMajor,
    env: process.env,
  })
  for (const message of resolved.warnings) warn(message)

  let tool: ToolId | null = null
  if (!project.script && project.tools.length === 1) {
    const only = project.tools[0]
    if (!only) {
      fail(NO_COMMAND)
      return
    }
    tool = only
    warn(defaultCommandWarning(tool))
  }

  // Everything above can be decided without a person at the keyboard.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail(TERMINAL_REQUIRED)
    return
  }

  if (!project.script && tool === null) {
    tool = await promptForTool(project.tools)
    warn(defaultCommandWarning(tool))
  }

  const action = await promptForAction()
  const environment = await promptForEnvironment(resolved.environments)

  if (action === 'migrate' && environment.name === 'production') {
    const apply = await confirmProduction()
    if (!apply) {
      console.log('Cancelled.')
      process.exitCode = 0
      return
    }
  }

  const selectedTool = toolForCommand(project, tool)
  const built = buildCommand({
    packageManager: project.packageManager,
    yarnMajor: project.yarnMajor,
    script: project.script,
    tool: selectedTool,
    prismaMajor: project.prismaMajor,
    hasVarlock: project.hasVarlock,
    payloadScript: project.payloadScript,
    payloadVercelPostgres: project.payloadVercelPostgres,
    supabasePackage: project.supabasePackage,
    action,
    environmentName: environment.name,
    sourceName: environment.sourceName,
    url: environment.url,
  })
  for (const message of built.warnings) warn(message)

  const code = await executeCommand({
    cwd: project.cwd,
    argv: built.argv,
    env: childEnv(project, tool, environment.url),
    infoLine: infoLine(action, environment.name, viaLabel(project, tool), built.display),
    successLine: action === 'status' ? 'Status completed.' : 'Migrations completed.',
  })
  process.exitCode = code
}

// A user script is the command, so several detected tools do not need a choice. Supabase
// is the exception the command builder needs: a script is not given `--remote`, and that
// warning is keyed off the tool id when detection came only from supabase/config.toml.
function toolForCommand(project: DetectedProject, selected: ToolId | null): ToolId | null {
  if (!project.script) return selected
  if (project.tools.includes('supabase')) return 'supabase'
  return null
}

// Scripts honor DATABASE_URL themselves. Payload's default command has no URL flag, so the
// child also gets the names its adapter reads.
function childEnv(project: DetectedProject, tool: ToolId | null, url: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url }
  if (project.script || tool !== 'payload') return env
  env.DATABASE_URI = url
  if (project.payloadVercelPostgres) env.POSTGRES_URL = url
  return env
}

function viaLabel(project: DetectedProject, tool: ToolId | null): string {
  if (project.script) return project.script.name
  if (tool) return TOOL_LABELS[tool]
  return 'command'
}

function infoLine(
  action: Action,
  environment: EnvironmentName,
  via: string,
  display: string,
): string {
  const actionLabel = action === 'status' ? 'Status' : 'Migrate'
  return `${actionLabel} against ${ENVIRONMENT_LABELS[environment]} (${via}): ${display}`
}

function defaultCommandWarning(tool: ToolId): string {
  return `No db:migrate or migrate script found. Using the default ${TOOL_LABELS[tool]} command.`
}

// inquirer 14 registers the choice list as `select`. The older `list` name is not a prompt type.
async function promptForTool(tools: readonly ToolId[]): Promise<ToolId> {
  const answer = await inquirer.prompt<{ tool: ToolId }>([
    {
      type: 'select',
      name: 'tool',
      message: 'More than one tool was found. Which should Sandpiper run?',
      choices: tools.map((tool) => ({ name: TOOL_LABELS[tool], value: tool })),
    },
  ])
  return answer.tool
}

async function promptForAction(): Promise<Action> {
  const answer = await inquirer.prompt<{ action: Action }>([
    {
      type: 'select',
      name: 'action',
      message: 'What do you want to do?',
      choices: [
        { name: 'Status', value: 'status' },
        { name: 'Migrate', value: 'migrate' },
      ],
      default: 'status',
    },
  ])
  return answer.action
}

async function promptForEnvironment(
  environments: readonly ResolvedEnvironment[],
): Promise<ResolvedEnvironment> {
  const answer = await inquirer.prompt<{ environment: EnvironmentName }>([
    {
      type: 'select',
      name: 'environment',
      message: 'Which environment?',
      choices: environments.map((environment) => ({
        name: ENVIRONMENT_LABELS[environment.name],
        value: environment.name,
      })),
    },
  ])
  const selected = environments.find((environment) => environment.name === answer.environment)
  if (!selected) throw new Error('The selected environment is not available.')
  return selected
}

async function confirmProduction(): Promise<boolean> {
  const answer = await inquirer.prompt<{ apply: boolean }>([
    {
      type: 'confirm',
      name: 'apply',
      message: 'Apply migrations to production?',
      default: false,
    },
  ])
  return answer.apply
}

function warn(message: string | null): void {
  if (message) ora().warn(chalk.yellowBright(message))
}

function fail(message: string, exitCode = 1): void {
  console.error(chalk.red(message))
  process.exitCode = exitCode
}
