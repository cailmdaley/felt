import { nonCoordinatorWorkers, type SwarmSummary, type SwarmWorker } from '../board/swarmTypes.js'
import type { Point, Rect, Viewport } from './camera.js'
import type { Place } from './framing.js'
import type { PlacedCity } from './types.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** Minimum and maximum satellite orbit radius in CSS pixels across zoom levels. */
export const ORBIT_MIN_PX = 24
export const ORBIT_MAX_PX = 56
/** Cap visible satellite orbs per coordinator so dense swarms stay legible. */
export const MAX_VISIBLE_ORBS = 10

export type OrbStatus = 'working' | 'waiting' | 'done' | 'stopped' | 'killed'

export interface SwarmClusterInput {
  city: PlacedCity
  summary: SwarmSummary
  at: Place
  screen: Point
  upp: number
  selected: boolean
  dimmed: boolean
}

export function workerOrbStatus(worker: Pick<SwarmWorker, 'status' | 'done' | 'killed'>): OrbStatus {
  if (worker.killed || worker.status === 'killed') return 'killed'
  if (worker.done || worker.status === 'done') return 'done'
  if (worker.status === 'working') return 'working'
  if (worker.status === 'stopped') return 'stopped'
  return 'waiting'
}

/** Smoothly scales the satellite ring radius with zoom (`upp`), clamped to [24px, 56px]. */
export function orbitRadiusPx(upp: number): number {
  if (!Number.isFinite(upp) || upp <= 0) return ORBIT_MIN_PX
  const farUpp = 0.28
  const nearUpp = 0.012
  const clamped = Math.max(nearUpp, Math.min(farUpp, upp))
  const t = (Math.log(farUpp) - Math.log(clamped)) / (Math.log(farUpp) - Math.log(nearUpp))
  return Math.round(ORBIT_MIN_PX + Math.max(0, Math.min(1, t)) * (ORBIT_MAX_PX - ORBIT_MIN_PX))
}

/**
 * Distributes `count` satellite workers around `(cx, cy)` at `radius`, leaving the
 * lower slot slightly clear for the clickable swarm count pill when possible.
 */
export function workerOrbitPositions(cx: number, cy: number, radius: number, count: number): Point[] {
  if (count <= 0) return []
  if (count === 1) {
    const a = -Math.PI / 4
    return [{ x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius }]
  }
  // Start at upper-left / top arc and distribute evenly around the full circle,
  // rotating half a step when even so orbs don't sit directly under the bottom pill.
  const start = -Math.PI / 2 - (count % 2 === 0 ? Math.PI / count : 0)
  const step = (2 * Math.PI) / count
  return Array.from({ length: count }, (_, i) => {
    const a = start + i * step
    return { x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius }
  })
}

export function formatSwarmPill(summary: SwarmSummary): string {
  const total = summary.worker_count || nonCoordinatorWorkers(summary.workers).length
  if (total <= 0) return '✦ swarm'
  if (summary.working_count > 0) return `✦ ${total} · ${summary.working_count} working`
  if (summary.waiting_count > 0) return `✦ ${total} · ${summary.waiting_count} waiting`
  if (summary.done_count > 0) return `✦ ${summary.done_count}/${total} done`
  return `✦ ${total}`
}

function swarmTooltip(city: PlacedCity, summary: SwarmSummary): string {
  const parts: string[] = [summary.title || city.name]
  if (summary.goal?.line) parts.push(summary.goal.line)
  const counts: string[] = []
  if (summary.working_count > 0) counts.push(`${summary.working_count} working`)
  if (summary.waiting_count > 0) counts.push(`${summary.waiting_count} waiting`)
  if (summary.done_count > 0) counts.push(`${summary.done_count} done`)
  if (counts.length) parts.push(counts.join(' · '))
  return parts.join(' — ')
}

const ORB_STATUS_RANK: Record<OrbStatus, number> = {
  working: 0,
  waiting: 1,
  done: 2,
  stopped: 3,
  killed: 4,
}

interface ClusterDom {
  key: string
  sig: string
  city: PlacedCity
  group: SVGGElement
  ring: SVGCircleElement
  filaments: SVGLineElement[]
  clusterEl: HTMLDivElement
  orbs: HTMLButtonElement[]
  pill: HTMLButtonElement
}

/**
 * Lightweight SVG + HTML constellation layer for active Antigravity swarms on the Fleet Map.
 * Draws glowing filaments and orbiting satellite worker orbs around each visible coordinator,
 * plus a compact clickable swarm count pill. Pointer events live strictly on orbs and pills
 * so map pan/zoom gestures pass straight through to the WebGL canvas.
 */
export class SwarmOverlay {
  readonly el = document.createElement('div')
  private readonly svg = document.createElementNS(SVG_NS, 'svg')
  private readonly nodesEl = document.createElement('div')
  private readonly clusters = new Map<string, ClusterDom>()
  private readonly onSelect: (city: PlacedCity, workerName?: string) => void
  private lastVp = ''

  constructor(onSelect: (city: PlacedCity, workerName?: string) => void) {
    this.onSelect = onSelect
    this.el.className = 'map-swarm-overlay'
    this.svg.setAttribute('class', 'map-swarm-svg')
    this.svg.setAttribute('aria-hidden', 'true')
    this.nodesEl.className = 'map-swarm-nodes'
    this.el.append(this.svg, this.nodesEl)
  }

  update(inputs: readonly SwarmClusterInput[], vp: Viewport, bounds: Rect | null): void {
    const vpKey = `${vp.w}x${vp.h}`
    if (vpKey !== this.lastVp) {
      this.lastVp = vpKey
      this.svg.setAttribute('viewBox', `0 0 ${Math.max(1, vp.w)} ${Math.max(1, vp.h)}`)
    }

    const activeKeys = new Set<string>()
    const margin = ORBIT_MAX_PX + 40

    for (const input of inputs) {
      const { city, summary, screen, upp, selected, dimmed } = input
      if (!bounds) continue
      if (
        screen.x < bounds.x0 - margin ||
        screen.x > bounds.x1 + margin ||
        screen.y < bounds.y0 - margin ||
        screen.y > bounds.y1 + margin
      ) {
        continue
      }

      const key = city.uid || city.id
      activeKeys.add(key)

      const workers = nonCoordinatorWorkers(summary.workers)
        .sort((a, b) => ORB_STATUS_RANK[workerOrbStatus(a)] - ORB_STATUS_RANK[workerOrbStatus(b)] || a.name.localeCompare(b.name))
        .slice(0, MAX_VISIBLE_ORBS)
      const pillText = formatSwarmPill(summary)
      const sig = [
        pillText,
        selected ? '1' : '0',
        dimmed ? '1' : '0',
        workers.map(w => `${w.name}:${workerOrbStatus(w)}`).join(','),
      ].join('|')

      let dom = this.clusters.get(key)
      if (!dom || dom.sig !== sig) {
        if (dom) this.removeCluster(dom)
        dom = this.createCluster(key, sig, city, summary, workers, pillText, selected, dimmed)
        this.clusters.set(key, dom)
      } else {
        dom.city = city
      }

      const radius = orbitRadiusPx(upp)
      const positions = workerOrbitPositions(screen.x, screen.y, radius, workers.length)

      dom.ring.setAttribute('cx', screen.x.toFixed(1))
      dom.ring.setAttribute('cy', screen.y.toFixed(1))
      dom.ring.setAttribute('r', String(radius))
      dom.ring.style.display = workers.length > 0 ? '' : 'none'

      for (let i = 0; i < workers.length; i++) {
        const pt = positions[i]
        const line = dom.filaments[i]
        line.setAttribute('x1', screen.x.toFixed(1))
        line.setAttribute('y1', screen.y.toFixed(1))
        line.setAttribute('x2', pt.x.toFixed(1))
        line.setAttribute('y2', pt.y.toFixed(1))
        dom.orbs[i].style.transform = `translate(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px)`
      }

      const pillX = Math.min(Math.max(screen.x, bounds.x0 + 64), bounds.x1 - 64)
      const pillY = Math.min(screen.y + (workers.length > 0 ? radius + 16 : 22), bounds.y1 - 16)
      dom.pill.style.transform = `translate(${pillX.toFixed(1)}px, ${pillY.toFixed(1)}px) translate(-50%, -50%)`
    }

    for (const [key, dom] of this.clusters) {
      if (!activeKeys.has(key)) {
        this.removeCluster(dom)
        this.clusters.delete(key)
      }
    }
  }

  clear(): void {
    for (const dom of this.clusters.values()) this.removeCluster(dom)
    this.clusters.clear()
  }

  dispose(): void {
    this.clear()
    this.el.remove()
  }

  private removeCluster(dom: ClusterDom): void {
    dom.group.remove()
    dom.clusterEl.remove()
  }

  private createCluster(
    key: string,
    sig: string,
    city: PlacedCity,
    summary: SwarmSummary,
    workers: readonly SwarmWorker[],
    pillText: string,
    selected: boolean,
    dimmed: boolean,
  ): ClusterDom {
    const group = document.createElementNS(SVG_NS, 'g')
    group.setAttribute('class', 'map-swarm-group')
    if (selected) group.setAttribute('data-selected', 'true')
    if (dimmed) group.setAttribute('data-dimmed', 'true')

    const ring = document.createElementNS(SVG_NS, 'circle')
    ring.setAttribute('class', 'map-swarm-orbit')
    group.append(ring)

    const clusterEl = document.createElement('div')
    clusterEl.className = 'map-swarm-cluster'
    clusterEl.dataset.city = key
    if (selected) clusterEl.dataset.selected = 'true'
    if (dimmed) clusterEl.dataset.dimmed = 'true'

    const filaments: SVGLineElement[] = []
    const orbs: HTMLButtonElement[] = []

    const stopPointer = (e: Event): void => {
      e.stopPropagation()
    }

    for (const worker of workers) {
      const status = workerOrbStatus(worker)
      const line = document.createElementNS(SVG_NS, 'line')
      line.setAttribute('class', `map-swarm-filament map-swarm-filament--${status}`)
      line.dataset.status = status
      group.append(line)
      filaments.push(line)

      const orb = document.createElement('button')
      orb.type = 'button'
      orb.className = `map-swarm-orb map-swarm-orb--${status}`
      orb.dataset.status = status
      orb.dataset.worker = worker.name
      orb.setAttribute('aria-label', `${worker.name} (${status}) in ${summary.title || city.name}`)
      orb.title = worker.task ? `${worker.name} · ${status} — ${worker.task}` : `${worker.name} · ${status}`

      const core = document.createElement('span')
      core.className = 'map-swarm-orb-core'
      core.setAttribute('aria-hidden', 'true')

      const tip = document.createElement('span')
      tip.className = 'map-swarm-tip'
      tip.setAttribute('aria-hidden', 'true')
      tip.textContent = `${worker.name} · ${status}`

      orb.append(core, tip)
      orb.addEventListener('pointerdown', stopPointer)
      orb.addEventListener('click', e => {
        e.stopPropagation()
        this.onSelect(this.clusters.get(key)?.city ?? city, worker.name)
      })
      clusterEl.append(orb)
      orbs.push(orb)
    }

    const pill = document.createElement('button')
    pill.type = 'button'
    pill.className = 'map-swarm-pill'
    if (selected) pill.dataset.selected = 'true'
    if (summary.working_count > 0) pill.dataset.working = 'true'
    pill.textContent = pillText
    pill.title = swarmTooltip(city, summary)
    pill.setAttribute('aria-label', `Open swarm ${summary.title || city.name}: ${pillText}`)
    pill.addEventListener('pointerdown', stopPointer)
    pill.addEventListener('click', e => {
      e.stopPropagation()
      this.onSelect(this.clusters.get(key)?.city ?? city)
    })
    clusterEl.append(pill)

    const dom: ClusterDom = { key, sig, city, group, ring, filaments, clusterEl, orbs, pill }
    this.svg.append(group)
    this.nodesEl.append(clusterEl)
    return dom
  }
}
