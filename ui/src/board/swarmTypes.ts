/** Wire shapes and defensive parsers for Antigravity `/swarm` state surfaced by Shuttle. */

export interface SwarmGoal {
  title: string
  line: string
}

export interface SwarmWorkspaceGit {
  branch?: string
  head?: string
  base_ref?: string
  commits?: string[]
  commit_count: number
  dirty_count: number
}

export interface SwarmWorker {
  name: string
  role: string
  status: 'working' | 'waiting' | 'done' | 'stopped' | 'killed' | string
  model?: string
  task?: string
  workspace_mode?: string
  workspace?: string
  conversation_id?: string
  wake_mode?: string
  phase?: string
  killed?: boolean
  done?: boolean
  last_seq?: number
  git?: SwarmWorkspaceGit
}

export interface SwarmPost {
  seq: number
  agent: string
  text: string
  time: string
  kind?: string
  channel?: string
  done?: boolean
}

export interface SwarmSummary {
  swarm_id: string
  title?: string
  goal?: SwarmGoal
  created_at?: string
  worker_count: number
  working_count: number
  waiting_count: number
  done_count: number
  stopped_count?: number
  killed_count?: number
  last_seq: number
  post_count?: number
  workers: SwarmWorker[]
  recent_posts?: SwarmPost[]
}

export interface SwarmPlan {
  goal?: SwarmGoal
  tasks?: Record<string, string>
  threads?: Array<{ id: string; title: string; goal: string; tasks: string[] }>
}

export interface SwarmAPIResponse {
  fiber_id?: string
  uid?: string
  origin?: string
  session_uuid: string
  active: boolean
  swarm: SwarmSummary
  plan?: SwarmPlan
  workers: SwarmWorker[]
  posts: SwarmPost[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function isCoordinatorWorker(worker: Pick<SwarmWorker, 'name' | 'role'>): boolean {
  return worker.role === 'coordinator' || worker.name === 'coordinator'
}

export function nonCoordinatorWorkers(workers: readonly SwarmWorker[]): SwarmWorker[] {
  return workers.filter(w => !isCoordinatorWorker(w))
}

export function parseSwarmGoal(raw: unknown): SwarmGoal | undefined {
  if (!isPlainObject(raw)) return undefined
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  const line = typeof raw.line === 'string' ? raw.line.trim() : ''
  if (!title && !line) return undefined
  return { title, line }
}

export function parseSwarmGit(raw: unknown): SwarmWorkspaceGit | undefined {
  if (!isPlainObject(raw)) return undefined
  const commit_count = finiteNumber(raw.commit_count) ?? 0
  const dirty_count = finiteNumber(raw.dirty_count) ?? 0
  const branch = nonEmptyString(raw.branch)
  const head = nonEmptyString(raw.head)
  const base_ref = nonEmptyString(raw.base_ref)
  const commits = Array.isArray(raw.commits)
    ? raw.commits.filter((c): c is string => typeof c === 'string' && c.length > 0)
    : undefined
  return {
    ...(branch ? { branch } : {}),
    ...(head ? { head } : {}),
    ...(base_ref ? { base_ref } : {}),
    ...(commits ? { commits } : {}),
    commit_count,
    dirty_count,
  }
}

export function parseSwarmWorker(raw: unknown): SwarmWorker | undefined {
  if (!isPlainObject(raw)) return undefined
  const name = nonEmptyString(raw.name)
  if (!name) return undefined
  const role = nonEmptyString(raw.role) ?? (name === 'coordinator' ? 'coordinator' : 'worker')
  const status = nonEmptyString(raw.status) ?? (raw.killed === true ? 'killed' : raw.done === true ? 'done' : 'waiting')
  const model = nonEmptyString(raw.model)
  const task = nonEmptyString(raw.task)
  const workspace_mode = nonEmptyString(raw.workspace_mode)
  const workspace = nonEmptyString(raw.workspace)
  const conversation_id = nonEmptyString(raw.conversation_id)
  const wake_mode = nonEmptyString(raw.wake_mode)
  const phase = nonEmptyString(raw.phase)
  const last_seq = finiteNumber(raw.last_seq)
  const git = parseSwarmGit(raw.git)
  return {
    name,
    role,
    status,
    ...(model ? { model } : {}),
    ...(task ? { task } : {}),
    ...(workspace_mode ? { workspace_mode } : {}),
    ...(workspace ? { workspace } : {}),
    ...(conversation_id ? { conversation_id } : {}),
    ...(wake_mode ? { wake_mode } : {}),
    ...(phase ? { phase } : {}),
    ...(typeof raw.killed === 'boolean' ? { killed: raw.killed } : {}),
    ...(typeof raw.done === 'boolean' ? { done: raw.done } : {}),
    ...(last_seq !== undefined ? { last_seq } : {}),
    ...(git ? { git } : {}),
  }
}

export function parseSwarmPost(raw: unknown): SwarmPost | undefined {
  if (!isPlainObject(raw)) return undefined
  const seq = finiteNumber(raw.seq)
  const agent = nonEmptyString(raw.agent)
  if (seq === undefined || !agent) return undefined
  const text = typeof raw.text === 'string' ? raw.text : ''
  const time = typeof raw.time === 'string' ? raw.time : ''
  const kind = nonEmptyString(raw.kind)
  const channel = nonEmptyString(raw.channel)
  return {
    seq,
    agent,
    text,
    time,
    ...(kind ? { kind } : {}),
    ...(channel ? { channel } : {}),
    ...(typeof raw.done === 'boolean' ? { done: raw.done } : {}),
  }
}

export function parseSwarmSummary(raw: unknown): SwarmSummary | undefined {
  if (!isPlainObject(raw)) return undefined
  const swarm_id = nonEmptyString(raw.swarm_id)
  if (!swarm_id) return undefined

  const workers: SwarmWorker[] = Array.isArray(raw.workers)
    ? raw.workers.map(parseSwarmWorker).filter((w): w is SwarmWorker => w !== undefined)
    : []
  const recent_posts: SwarmPost[] | undefined = Array.isArray(raw.recent_posts)
    ? raw.recent_posts.map(parseSwarmPost).filter((p): p is SwarmPost => p !== undefined)
    : undefined

  const sub = nonCoordinatorWorkers(workers)
  const countStatus = (target: string): number => sub.filter(w => w.status === target).length

  const worker_count = finiteNumber(raw.worker_count) ?? sub.length
  const working_count = finiteNumber(raw.working_count) ?? countStatus('working')
  const waiting_count = finiteNumber(raw.waiting_count) ?? countStatus('waiting')
  const done_count = finiteNumber(raw.done_count) ?? sub.filter(w => w.status === 'done' || w.done === true).length
  const stopped_count = finiteNumber(raw.stopped_count)
  const killed_count = finiteNumber(raw.killed_count)
  const post_count = finiteNumber(raw.post_count)
  const maxRecentSeq = recent_posts?.reduce((max, p) => Math.max(max, p.seq), 0) ?? 0
  const last_seq = finiteNumber(raw.last_seq) ?? maxRecentSeq

  const title = nonEmptyString(raw.title)
  const goal = parseSwarmGoal(raw.goal)
  const created_at = nonEmptyString(raw.created_at)

  return {
    swarm_id,
    ...(title ? { title } : {}),
    ...(goal ? { goal } : {}),
    ...(created_at ? { created_at } : {}),
    worker_count,
    working_count,
    waiting_count,
    done_count,
    ...(stopped_count !== undefined ? { stopped_count } : {}),
    ...(killed_count !== undefined ? { killed_count } : {}),
    last_seq,
    ...(post_count !== undefined ? { post_count } : {}),
    workers,
    ...(recent_posts ? { recent_posts } : {}),
  }
}

export function parseSwarmPlan(raw: unknown): SwarmPlan | undefined {
  if (!isPlainObject(raw)) return undefined
  const goal = parseSwarmGoal(raw.goal)
  let tasks: Record<string, string> | undefined
  if (isPlainObject(raw.tasks)) {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim()
    }
    if (Object.keys(out).length > 0) tasks = out
  }
  let threads: SwarmPlan['threads']
  if (Array.isArray(raw.threads)) {
    const list: NonNullable<SwarmPlan['threads']> = []
    for (const item of raw.threads) {
      if (!isPlainObject(item)) continue
      const id = nonEmptyString(item.id)
      const title = nonEmptyString(item.title) ?? id
      if (!id || !title) continue
      list.push({
        id,
        title,
        goal: typeof item.goal === 'string' ? item.goal : '',
        tasks: Array.isArray(item.tasks) ? item.tasks.filter((t): t is string => typeof t === 'string') : [],
      })
    }
    if (list.length > 0) threads = list
  }
  if (!goal && !tasks && !threads) return undefined
  return {
    ...(goal ? { goal } : {}),
    ...(tasks ? { tasks } : {}),
    ...(threads ? { threads } : {}),
  }
}

export function parseSwarmAPIResponse(raw: unknown): SwarmAPIResponse | undefined {
  if (!isPlainObject(raw)) return undefined
  const swarm = parseSwarmSummary(raw.swarm)
  if (!swarm) return undefined
  const workers = Array.isArray(raw.workers)
    ? raw.workers.map(parseSwarmWorker).filter((w): w is SwarmWorker => w !== undefined)
    : swarm.workers
  const posts = Array.isArray(raw.posts)
    ? raw.posts.map(parseSwarmPost).filter((p): p is SwarmPost => p !== undefined)
    : swarm.recent_posts ?? []
  const plan = parseSwarmPlan(raw.plan)
  const fiber_id = nonEmptyString(raw.fiber_id)
  const uid = nonEmptyString(raw.uid)
  const origin = nonEmptyString(raw.origin)
  return {
    ...(fiber_id ? { fiber_id } : {}),
    ...(uid ? { uid } : {}),
    ...(origin ? { origin } : {}),
    session_uuid: typeof raw.session_uuid === 'string' ? raw.session_uuid : '',
    active: raw.active === true,
    swarm,
    ...(plan ? { plan } : {}),
    workers,
    posts,
  }
}

/** Deterministic structural fingerprint for change detection across polls. */
export function swarmSummaryKey(summary: SwarmSummary | undefined): string {
  if (!summary) return ''
  const workers = summary.workers
    .map(w => [
      w.name,
      w.role,
      w.status,
      w.model ?? '',
      w.task ?? '',
      w.workspace_mode ?? '',
      w.phase ?? '',
      w.done ? '1' : '0',
      w.killed ? '1' : '0',
      w.last_seq ?? '',
      w.git ? `${w.git.commit_count}/${w.git.dirty_count}` : '',
    ].join('\u001f'))
    .join('\u001e')
  const recent = (summary.recent_posts ?? []).map(p => `${p.seq}:${p.agent}:${p.done ? 1 : 0}`).join(',')
  return [
    summary.swarm_id,
    summary.title ?? '',
    summary.goal?.title ?? '',
    summary.goal?.line ?? '',
    summary.worker_count,
    summary.working_count,
    summary.waiting_count,
    summary.done_count,
    summary.stopped_count ?? '',
    summary.killed_count ?? '',
    summary.last_seq,
    summary.post_count ?? '',
    workers,
    recent,
  ].join('\u001d')
}

export function swarmSummaryEqual(a: SwarmSummary | undefined, b: SwarmSummary | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return swarmSummaryKey(a) === swarmSummaryKey(b)
}
