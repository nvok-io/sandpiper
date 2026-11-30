import chalk from 'chalk'

import { EnvError, FlowStop, ProjectError } from './errors.ts'
import { generate } from './generate.ts'
import { loadProject } from './project.ts'
import { cancel, confirm, halt, selectOne, warn } from './prompts.ts'
import { applyMigrations, refuseDirtyTree, showStatus } from './remote.ts'
import {
  discoverTargets,
  missingTargetsMessage,
  readSchemaFile,
  shellOverrideWarnings,
  shownSecret,
} from './schema.ts'

import type { DetectedProject, ToolId } from './project.ts'
import type { Target } from './schema.ts'

type Action = 'status' | 'migrate' | 'generate'

const NO_COMMAND =
  'No db:migrate or migrate script found, and no supported tool (Prisma, Drizzle, Payload, or Supabase) was detected.'

const TERMINAL_REQUIRED = 'Run sandpiper in a terminal.'

const TOOL_LABELS = {
  prisma: 'Prisma',
  drizzle: 'Drizzle',
  payload: 'Payload',
  supabase: 'Supabase CLI',
} as const satisfies Record<ToolId, string>

/**
 * Runs the interactive flow in the current directory. It loads the project, refuses without a TTY,
 * asks for the action, and hands off to Status, Migrate, or Generate. A `ProjectError`, `EnvError`,
 * or `FlowStop` becomes a message and `process.exitCode`: a cancel prints plainly and exits 0, and
 * a refusal prints in red. Ctrl+C at a prompt and any unexpected error are rethrown for `index.ts`.
 * It never calls `process.exit`.
 */
export async function run(): Promise<void> {
  try {
    await runFlow()
  } catch (error) {
    if (error instanceof Error && error.name === 'ExitPromptError') throw error
    if (error instanceof ProjectError || error instanceof EnvError) {
      fail(error.message, error.exitCode)
      return
    }
    if (error instanceof FlowStop) {
      if (!error.message) {
        process.exitCode = error.exitCode
        return
      }
      if (error.exitCode === 0) console.log(error.message)
      else fail(error.message, error.exitCode)
      return
    }
    throw error
  }
}

async function runFlow(): Promise<void> {
  const project = await loadProject(process.cwd())
  if (project.packageManagerWarning) warn(project.packageManagerWarning)

  if (!project.script && project.tools.length === 0) {
    fail(NO_COMMAND)
    return
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail(TERMINAL_REQUIRED)
    return
  }

  const action = await promptForAction()
  if (action === 'generate') {
    await generate(project)
    return
  }

  const tool = await selectTool(project)
  if (action === 'migrate') await refuseDirtyTree(project, effectiveTool(project, tool))

  for (const message of shellOverrideWarnings(
    project.config.dbEnvVar,
    project.config.schemaFile,
    process.env,
  )) {
    warn(message)
  }
  if (project.adapters.length === 1 && project.adapters[0] === 'db-d1-sqlite') {
    warn(
      'Cloudflare D1 is reached through a Worker binding, not a connection URI. Apply D1 migrations with wrangler or your deploy pipeline instead.',
    )
    const proceed = await confirm('Continue anyway?', false)
    if (!proceed) cancel()
  }

  const schemaText = await readSchemaFile(project.cwd, project.config.schemaFile)
  const discovered = discoverTargets({
    config: project.config,
    schemaText,
    env: process.env,
  })
  for (const message of discovered.warnings) warn(message)
  if (discovered.targets.length === 0) halt(missingTargetsMessage(project.config))

  const target = await promptForTarget(discovered.targets)
  if (target.sensitive === false) {
    warn(
      `${target.key} is not marked @sensitive in ${project.config.schemaFile}, so varlock will not redact it in logs. Add "# @sensitive" above it.`,
    )
  }

  const selected = effectiveTool(project, tool)
  if (action === 'status') {
    await showStatus({ project, tool: selected, target })
    return
  }
  await applyMigrations({ project, tool: selected, target })
}

function effectiveTool(project: DetectedProject, selected: ToolId | null): ToolId | null {
  if (!project.script) return selected
  if (project.tools.length === 1) return project.tools[0]!
  return null
}

async function selectTool(project: DetectedProject): Promise<ToolId | null> {
  if (project.script) return null
  if (project.tools.length === 1) {
    const only = project.tools[0]!
    warn(defaultCommandWarning(only))
    return only
  }
  const tool = await selectOne(
    'More than one tool was found. Which should Sandpiper run?',
    project.tools.map((entry) => ({ name: TOOL_LABELS[entry], value: entry })),
  )
  warn(defaultCommandWarning(tool))
  return tool
}

async function promptForAction(): Promise<Action> {
  return selectOne(
    'What do you want to do?',
    [
      { name: 'Status', value: 'status' },
      { name: 'Migrate', value: 'migrate' },
      { name: 'Generate', value: 'generate' },
    ],
    'status',
  )
}

async function promptForTarget(targets: readonly Target[]): Promise<Target> {
  const index = await selectOne(
    'Which database?',
    targets.map((target, position) => ({
      name: `${target.label}  ${target.key} → ${shownSecret(target.value)}`,
      value: String(position),
    })),
  )
  const target = targets[Number(index)]
  if (!target) halt('The selected database is not available.')
  return target
}

function defaultCommandWarning(tool: ToolId): string {
  return `No db:migrate or migrate script found. Using the default ${TOOL_LABELS[tool]} command.`
}

function fail(message: string, exitCode = 1): void {
  console.error(chalk.red(message))
  process.exitCode = exitCode
}
