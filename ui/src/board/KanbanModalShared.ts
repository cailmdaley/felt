import type { KanbanCard } from './KanbanTypes.js'

/**
 * The one launch request every gesture sends: `POST /api/v1/dispatch` with
 * `force` + `ad_hoc`, owner-routed by `origin`. The daemon reopens a closed
 * lifecycle itself and launches on the owning host regardless of poll
 * eligibility. `resume_mode` is explicit on every launch — `fresh` starts a
 * new session, `previous` resumes the fiber's `shuttle.session_uuid`, and
 * `continue` lets the daemon choose by the worker's state — and
 * `user_message` rides inline into the worker's prompt. `project_dir` is a
 * directory a human confirmed after a start was refused for want of one
 * ({@link needsProjectDir}); the owning host's CLI validates and saves it.
 * A booting daemon's 503 comes back as a response, not a throw: the caller
 * reads it as "nothing was launched" ({@link dispatchFailureMessage}).
 */
/** An image pasted into a worker's line: base64 bytes the owning daemon lands on the worker's host. */
export interface PastedImage { name: string; data: string }

export function postForceDispatch(
  shuttleBase: string,
  card: Pick<KanbanCard, 'id' | 'originId'>,
  fields: { resume_mode: 'fresh' | 'previous' | 'continue'; user_message?: string; message_id?: string; images?: PastedImage[]; project_dir?: string; existing_only?: boolean },
): Promise<Response> {
  return fetch(`${shuttleBase}/api/v1/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fiber_id: card.id,
      origin: card.originId,
      force: true,
      ad_hoc: true,
      ...fields,
    }),
  })
}

/** What a refused dispatch says: the readiness rejection explains that no
 *  launch occurred; otherwise, the structured ineligibility copy when the
 *  daemon sent any (it names the actual host / project_dir), else its
 *  `error`, else `fallback`. A start that could not arm its fiber
 *  (`arm_refused`) reads as the owning host's reason — the Shuttle CLI's own
 *  words when it refused — placed on that host, where any command it names
 *  runs. */
export function dispatchFailureMessage(body: DispatchFailureBody, fallback: string, status?: number): string {
  if (status === 503 && body.error === 'booting' && body.ready === false) {
    return 'The daemon is starting. Nothing was launched; try again shortly.'
  }
  if (body.reason === 'arm_refused' && body.message?.trim()) {
    const reason = body.message.trim()
    return body.host ? `On ${body.host}: ${reason}` : reason
  }
  // The owner may still act on it: a failed forward can lose only the owner's answer.
  if (body.reason === 'forward_failed') {
    return "Shuttle could not confirm this was delivered, and it may still arrive. Check the worker's conversation before sending again."
  }
  if (body.reason || body.detail || body.message) return dispatchIneligibleReason(body)
  return body.error || fallback
}

/** True when a refused start can go ahead once a human names the fiber's
 *  project directory: the block has none, or one this host rejected. */
export function needsProjectDir(body: DispatchFailureBody): boolean {
  return body.reason === 'arm_refused' && body.needs === 'project_dir'
}

export function isAgentCard(card: KanbanCard): boolean {
  return card.shuttleKind !== undefined ||
    card.shuttleAgent !== undefined
}

/** A refused dispatch's JSON body: the ineligibility fields, or a bare `error`.
 *  A start refused while arming (`reason: 'arm_refused'`) adds the owning `host` and,
 *  when a human must supply a block field first, `needs`. */
export type DispatchFailureBody = DispatchIneligibleBody & {
  error?: string
  ready?: boolean
  host?: string
  needs?: string
}

/** The structured shape a 422 not_eligible dispatch response can carry. */
export interface DispatchIneligibleBody {
  reason?: string
  /** Specific cause code emitted by the daemon. */
  detail?: string
  /** Pre-composed human message from the daemon. */
  message?: string
}

/**
 * Map a 422 not_eligible dispatch response to a message readable by a human.
 *
 * The daemon returns a `detail` code (e.g. `homed_elsewhere`,
 * `project_dir_missing`, `disabled`, `closed`) and often a pre-composed
 * `message`. The daemon's `message` wins when present (it can name the actual
 * host / project_dir), then per-`detail` copy, then the `reason` string. The
 * flat "disabled, not yet due, or closed" is the last resort for a bare
 * `not_eligible` with no detail.
 */
export function dispatchIneligibleReason(body: DispatchIneligibleBody): string {
  if (body.message && body.message.trim()) return body.message.trim()

  const code = body.detail ?? body.reason
  switch (code) {
    case 'homed_elsewhere':
      return 'This fiber is homed on another host and can only run there.'
    case 'project_dir_missing':
      return 'The fiber\'s project_dir does not exist on the owning host.'
    case 'unreadable':
      return 'This fiber file no longer parses — fix its frontmatter before dispatching.'
    case 'no_shuttle_block':
      return 'Fiber has no shuttle: block to dispatch.'
    case 'not_due_or_blocked':
      return 'Not yet due, or blocked by an unmet dependency.'
    case 'disabled':
      return 'Draft — set status: active to allow dispatch.'
    case 'closed':
      return 'Fiber is closed — reopen it before dispatching.'
    case 'rex_server_unavailable':
      return "Open Rex on the daemon's machine and grant Rex Server access in System Settings → Privacy & Security → Full Disk Access, then dispatch again."
    // macOS: the daemon refuses to be the process that forks the tmux server,
    // because macOS would then charge every worker's file access to the
    // daemon's binary. Fallback copy only — the daemon's own message (which
    // explains the "erlexec" prompts) wins above.
    case 'tmux_server_unavailable':
      return "No tmux server on the daemon's machine — start one from a terminal (tmux new-session -d -s shuttle-anchor) and dispatch again."
    case 'not_eligible':
    case undefined:
      return 'Not currently eligible — the fiber may be disabled, not yet due, or already closed.'
    default:
      return `Not eligible: ${code}`
  }
}

/** Snapshot each Desk column list's vertical scroll offset under `root`. */
export function captureColumnScroll(root: HTMLElement): Record<string, number> {
  const columns: Record<string, number> = {}
  for (const col of root.querySelectorAll<HTMLElement>('.kbn-col[data-column]')) {
    const list = col.querySelector<HTMLElement>('.kbn-col-list')
    if (list) columns[col.dataset.column!] = list.scrollTop
  }
  return columns
}

/** Restore each Desk column list's vertical scroll offset under `root`. */
export function restoreColumnScroll(root: HTMLElement, columns: Record<string, number>): void {
  for (const col of root.querySelectorAll<HTMLElement>('.kbn-col[data-column]')) {
    const list = col.querySelector<HTMLElement>('.kbn-col-list')
    const top = columns[col.dataset.column!]
    if (list && top !== undefined) list.scrollTop = top
  }
}
