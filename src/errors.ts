export class ProjectError extends Error {
  readonly exitCode = 1

  constructor(message: string) {
    super(message)
    this.name = 'ProjectError'
  }
}

export class EnvError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = 'EnvError'
    this.exitCode = exitCode
  }
}

// A stop the operator or a safety check chose. Exit 0 is a cancellation.
// Exit 1 (or a child status) is a refusal. The message is already what the
// operator should read; an empty message means something else already printed it.
export class FlowStop extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = 'FlowStop'
    this.exitCode = exitCode
  }
}
