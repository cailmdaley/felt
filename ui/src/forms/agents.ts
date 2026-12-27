import { getDaemonJson } from '../board/daemonApi.js'

/** One base agent of the daemon's `GET /api/v1/agents` registry, as the
 *  pickers read it. */
export interface AgentEntry {
  id: string
  cli?: string
  model?: string
  /** The model it launches on its host, with the version where that is known: "Opus 5.6". */
  model_name?: string
  default: boolean
  /** Harness-native effort tokens this agent accepts; empty/absent = no effort axis. */
  effort_levels?: string[]
  /** Concrete token applied when the fiber omits an explicit effort. */
  default_effort?: string | null
  /** Whether the harness supports `--chrome` (claude only). */
  chrome_capable?: boolean
  /** Whether Shuttle may choose it for a fiber that names no agent. */
  auto?: boolean
  /** Alias records resolve to base + axes; the pickers list base agents only. */
  alias_of?: string | null
}

/**
 * The agents a host can run, aliases included: `origin`'s own registry, since
 * one id can launch different models on two hosts, or this daemon's when none
 * is named or that host does not answer.
 */
export async function fetchAgents(base: string, origin?: string): Promise<AgentEntry[]> {
  if (origin) {
    try {
      const raw = await getDaemonJson<AgentEntry[]>(`${base}/api/v1/agents?origin=${encodeURIComponent(origin)}`)
      if (Array.isArray(raw) && raw.length) return raw
    } catch {
      // This daemon's registry stands in.
    }
  }
  const raw = await getDaemonJson<AgentEntry[]>(`${base}/api/v1/agents`)
  return Array.isArray(raw) ? raw : []
}

/** An agent as a picker's row: its id and the model it launches. */
export function agentLabel(agent: AgentEntry): string {
  const model = agent.model_name ?? agent.model
  return model ? `${agent.id} · ${model}` : agent.id
}

/**
 * What the pickers offer for a fiber that names no agent: Shuttle's choice among
 * the registry's `auto` agents, or its default one. It accepts what any of them
 * accepts, and has no default effort of its own.
 */
export function unsetAgent(agents: readonly AgentEntry[]): AgentEntry & { label: string } {
  const auto = agents.filter((a) => a.auto)
  const fallback = agents.find((a) => a.default) ?? agents[0]
  const candidates = auto.length ? auto : fallback ? [fallback] : []
  return {
    id: '',
    label: auto.length ? 'Shuttle chooses' : `Default (${fallback?.id ?? 'none'})`,
    default: false,
    cli: candidates.some((a) => a.cli === 'claude') ? 'claude' : candidates[0]?.cli,
    effort_levels: candidates.map((a) => a.effort_levels ?? []).reduce((a, b) => (b.length > a.length ? b : a), []),
    chrome_capable: candidates.some((a) => a.chrome_capable),
  }
}

/** The empty effort: each agent runs at its own default. */
export const DEFAULT_EFFORT_LABEL = 'default effort'

interface GroupableAgent {
  id: string
  cli?: string
}

/** Keep registry order independent of the order presented in every picker. */
export function agentGroups<T extends GroupableAgent>(agents: readonly T[]): { label: string; agents: T[] }[] {
  const labels: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi', antigravity: 'Antigravity' }
  const groups = new Map<string, T[]>()
  for (const agent of agents) {
    const cli = agent.cli || agent.id.split('-')[0]
    const label = labels[cli] ?? (agent.cli || 'Other')
    const group = groups.get(label) ?? []
    group.push(agent)
    groups.set(label, group)
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([label, entries]) => ({
    label,
    agents: entries.sort((a, b) => a.id.localeCompare(b.id, 'en')),
  }))
}

/**
 * The effort a picker shows and submits for `agent`: the chosen level when the
 * agent accepts it, else the agent's own default, else none (`''`).
 */
export function resolveEffort(agent: AgentEntry | undefined, effort: string): string {
  const levels = agent?.effort_levels ?? []
  if (levels.includes(effort)) return effort
  return agent?.default_effort && levels.includes(agent.default_effort) ? agent.default_effort : ''
}
