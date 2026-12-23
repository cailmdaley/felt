// Capture seeds effort from the selected agent's registry record.
export const CAPTURE_DEFAULT_AGENT = 'claude-opus'
export const CAPTURE_DEFAULT_EFFORT = 'xhigh'

export interface CaptureRequestInput {
  prompt: string
  /** Names this request to its owner, which launches once per id. */
  messageId: string
  projectDir: string
  origin: string
  agent: string
  effort?: string
  chrome?: boolean
  ultracode?: boolean
  /** The app whose Rex moves to the new thread; none moves without it. */
  showIn?: 'ios' | 'macos'
}

export interface CaptureResponseData {
  spawned?: boolean
  tmux_session?: string
  /** Whether Rex moved to the new thread, when it was asked to. */
  went?: boolean
  reason?: string
  error?: string
  message?: string
}

export type CaptureOutcome =
  | { kind: 'spawned'; tmuxSession: string; went: boolean }
  | { kind: 'error'; message: string }

export function captureRequestBody(input: CaptureRequestInput): Record<string, unknown> {
  return {
    prompt: input.prompt.trim(),
    message_id: input.messageId,
    project_dir: input.projectDir,
    origin: input.origin,
    agent: input.agent,
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.chrome ? { chrome: true } : {}),
    ...(input.ultracode ? { ultracode: true } : {}),
    ...(input.showIn ? { focus: true, platform: input.showIn } : {}),
  }
}

export function captureOutcome(
  response: Pick<Response, 'ok' | 'status'>,
  data: CaptureResponseData,
  options: { projectDir: string },
): CaptureOutcome {
  if (response.ok && data.spawned === true) return { kind: 'spawned', tmuxSession: data.tmux_session ?? '', went: data.went === true }
  return { kind: 'error', message: data.reason === 'project_dir_missing'
    ? `Project directory not found on the daemon: ${options.projectDir}`
    : data.message || data.error || data.reason || `Capture failed (${response.status})` }
}
