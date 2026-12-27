import { useEffect, useState } from 'react'
import { fetchAgents, type AgentEntry } from './agents'
import type { Host } from './projectModel'

/**
 * The base agents of the host a form points at. `null` until a non-empty list
 * arrives, and for good when no daemon answers, so each form keeps whatever it
 * shows in the meantime; another host's list replaces the last once it lands.
 */
export function useAgentRegistry(shuttleBase: string, host: Host): AgentEntry[] | null {
  const [agents, setAgents] = useState<AgentEntry[] | null>(null)
  const origin = host.isLocal ? undefined : host.id
  useEffect(() => {
    let cancelled = false
    fetchAgents(shuttleBase, origin)
      .then((raw) => {
        const list = raw.filter((a) => !a.alias_of)
        if (!cancelled && list.length) setAgents(list)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [shuttleBase, origin])
  return agents
}
