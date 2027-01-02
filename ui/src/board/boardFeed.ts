import { getDaemonJson } from './daemonApi.js'
import type { BoardOption, SkepticVerdict, StoredDecision } from './decisions.js'
import { MarkWrites } from './markWrites.js'

/**
 * One family-board record as `GET /api/v1/board/family` serves it. `fiber` is
 * the record's subject; `by` and `to` are who spoke and who it was for.
 */
export interface BoardRecord {
  id: string
  kind: string
  timestamp: number
  /** A remote record's first arrival at this daemon. */
  received_at?: number
  fiber?: string
  /** `person` names someone of another fleet: who wrote a post received here, or whom one went to. */
  by?: { fiber?: string; session?: string; label?: string; person?: string }
  to?: { fiber?: string; session?: string; label?: string; person?: string }
  text?: string
  verdict?: string
  /** Who the daemon says wrote it: a member's path, a label, or a session. */
  actor?: string
  /** The absolute paths a post attaches, each also a sent file. */
  files?: string[]
  originName?: string
  /** Structured choices attached to an ask, post, or close. */
  options?: BoardOption[]
  /** The earlier record id that this correction supersedes. */
  corrects?: string
}

/**
 * The line a fiber waits on the human with: its record's id and time, and,
 * once its family's records hold it, its kind (`post`, `asked` or `closed`),
 * its words, the files it attached, and who wrote it when that is another
 * person or their agent.
 */
export interface Wait { id: string; at: number; kind?: string; text?: string; files?: string[]; from?: string }

/** What waits on the human, by fiber: each line the daemon says stands, filled in from its record where that is held. */
export function settleWaits(lines: Iterable<readonly [uid: string, line: Wait]>, record: (id: string) => BoardRecord | undefined): Map<string, Wait> {
  const waits = new Map<string, Wait>()
  for (const [uid, line] of lines) {
    const held = record(line.id)
    waits.set(uid, held ? { ...line, kind: held.kind, text: held.text, files: held.files, ...held.by?.person ? { from: held.by.label ?? held.by.person } : {} } : line)
  }
  return waits
}

/**
 * Up to when something is read: `here` on this daemon's arrival clock, and
 * `elsewhere` as marked through another host's daemon, which a line written by
 * then was read by, whenever it arrived here.
 */
export interface ReadMark { here?: number; elsewhere?: number }
const UNREAD: ReadMark = {}
/** Whether a line is read up to `mark`. */
export const readBy = (mark: ReadMark, line: { at: number; arrived: number }): boolean =>
  line.arrived <= (mark.here ?? -Infinity) || line.at <= (mark.elsewhere ?? -Infinity)

/** A mark made here, and once it is saved, until when it stands over the daemon's word. */
interface Mine { at: number; until?: number }
/** A mark's key: its verb, the channel key or fiber uid, and its time. */
const MARK = /^(clear|unclear|read|unread):(.+):(\d+)$/
/** How long a saved mark stands over the daemon's word: longer than any read already under way. */
const SAVED_MS = 60_000
/** How long what was read by sight waits for more of it before it is written. */
const SIGHT_MS = 1_500

/** When a record reached this daemon: its arrival, for a remote one, else its time. */
export const arrived = (record: BoardRecord): number => record.received_at ?? record.timestamp

/** One family's records, read a window at a time; `loaded` once its first read has answered, `failed` while its last read did not. */
interface Family { records: Map<string, BoardRecord>; cursor: number; pending: boolean; loaded: boolean; failed: boolean }

/** A family's slot, empty, reaching back over the board's reach. */
const fresh = (reachMs: number): Family => ({ records: new Map(), cursor: Date.now() - reachMs + OVERLAP_MS, pending: false, loaded: false, failed: false })

/** Each read of a family asks again for this much before the newest record it holds, so a record written late is not missed. */
const OVERLAP_MS = 60_000

/**
 * The family board's records, by family (each named by its top-level's uid),
 * over the board's reach, and what waits on the human across the whole board:
 * what the Desk, Channels and a constitution's view read of what a family
 * said. `read` asks each family for what arrived since the newest record it
 * holds; `readBoard` asks once for every family's at once (what Find searches
 * across the board). Every answer also says, for the whole board, each fiber's line to the
 * human that nothing has handled (a post, a question or a close). `clear`
 * handles a line by hand, and `putDown` and `readChannel` mark what was read;
 * every mark stands here at once and is written until the daemon has it ({@link MarkWrites}). A listener hears a family whose records changed, or
 * a change in what waits.
 */
export class BoardFeed {
  /** How far back the board keeps records, as the daemon last said. */
  reachMs = 14 * 86_400_000
  private readonly families = new Map<string, Family>()
  /** Every family's records together, as `readBoard` reads them. */
  private board: Family | null = null
  /** The line each fiber addressed to the human and they have not handled, over the board's whole reach, as the newest read said. */
  private lines = new Map<string, Wait>()
  /** Each fiber's line the human cleared here, by its time: it stays handled whatever a read already under way says. */
  private readonly cleared = new Map<string, Mine>()
  /** What the daemon says is read, by channel key or fiber uid. */
  private marks: Readonly<Record<string, ReadMark>> = {}
  private readSaid = ''
  /** What was marked read here, which stands over {@link marks}; an undo stands as -Infinity. */
  private readonly mine = new Map<string, Mine>()
  private readonly writes: MarkWrites
  /** `lines`, less what was cleared here, each with its record once a family holds it. */
  private waits = new Map<string, Wait>()
  /** Folded decisions per fiber uid and decision id (latest timestamp wins). */
  private decisionMap: Record<string, Record<string, StoredDecision>> = {}
  /** Latest cross-family skeptic verdict per fiber uid. */
  private skepticMap: Record<string, SkepticVerdict> = {}
  /** Map of superseded record id -> correcting record id. */
  private supersededMap: Record<string, string> = {}
  private readonly base: string
  private readonly listeners = new Set<() => void>()
  constructor(base: string) {
    this.base = base
    this.writes = new MarkWrites(base, { saved: keys => this.yieldMarks(keys), changed: () => this.changed() })
    this.resume()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private changed(): void { for (const listener of this.listeners) listener() }

  /** The records the families hold, a record two of them share once. */
  records(uids: Iterable<string>): BoardRecord[] {
    const all = new Map<string, BoardRecord>()
    for (const uid of uids) for (const record of this.families.get(uid)?.records.values() ?? []) all.set(record.id, record)
    return [...all.values()]
  }
  /** Every family's records, as the last `readBoard` left them. */
  boardRecords(): BoardRecord[] { return [...this.board?.records.values() ?? []] }
  /** Each fiber whose line to the human waits on them, by uid. */
  get waiting(): ReadonlyMap<string, Wait> { return this.waits }
  /** Persisted decisions folded for `uid` (empty object when none). */
  decisionsFor(uid: string): Readonly<Record<string, StoredDecision>> { return this.decisionMap[uid] ?? {} }
  /** Every persisted decision across all fibers, keyed by fiber uid then decision id. */
  allDecisions(): Readonly<Record<string, Readonly<Record<string, StoredDecision>>>> { return this.decisionMap }
  /** Latest cross-family skeptic verdict for `uid`, if any. */
  skepticFor(uid: string): SkepticVerdict | undefined { return this.skepticMap[uid] }
  /** All folded skeptic verdicts, keyed by fiber uid. */
  allSkeptics(): Readonly<Record<string, SkepticVerdict>> { return this.skepticMap }
  /** The correcting record id that supersedes `recordId`, if any. */
  supersededBy(recordId: string): string | undefined { return this.supersededMap[recordId] }
  /** Full map of superseded record ids -> correcting record ids. */
  allSuperseded(): Readonly<Record<string, string>> { return this.supersededMap }
  /** Optimistically merges local decisions into the cache until the next board poll confirms them. */
  applyDecisions(uid: string, list: readonly StoredDecision[]): void {
    const bucket = { ...(this.decisionMap[uid] ?? {}) }
    for (const item of list) {
      if (!item.choice) delete bucket[item.id]
      else bucket[item.id] = item
    }
    this.decisionMap = { ...this.decisionMap, [uid]: bucket }
    this.changed()
  }
  /** Optimistically stores a freshly returned skeptic verdict for `uid`. */
  applySkeptic(uid: string, verdict: SkepticVerdict): void {
    this.skepticMap = { ...this.skepticMap, [uid]: verdict }
    this.changed()
  }
  /** Whether a family's last read did not answer. */
  failed(uid: string): boolean { return !!this.families.get(uid)?.failed }
  /** Whether every listed family has finished at least one read (or there are none to wait for). */
  ready(uids: Iterable<string>): boolean {
    for (const uid of uids) if (!this.families.get(uid)?.loaded) return false
    return true
  }

  /** A record some family holds. */
  private record(id: string): BoardRecord | undefined {
    for (const family of [...this.families.values(), ...this.board ? [this.board] : []]) {
      const record = family.records.get(id)
      if (record) return record
    }
    return undefined
  }
  /** Draws `waits` again from the lines and the records; says whether what waits changed. */
  private settle(): boolean {
    const now = Date.now()
    for (const held of [this.cleared, this.mine]) for (const [key, mark] of held) if (mark.until !== undefined && mark.until < now) held.delete(key)
    const standing = [...this.lines].filter(([uid, line]) => (this.cleared.get(uid)?.at ?? -Infinity) < line.at)
    const waits = settleWaits(standing, id => this.record(id))
    const changed = waits.size !== this.waits.size || [...waits].some(([uid, wait]) => this.waits.get(uid)?.id !== wait.id || this.waits.get(uid)?.kind !== wait.kind)
    this.waits = waits
    return changed
  }

  /** Whether the daemon has said what is read. */
  get knowsRead(): boolean { return this.readSaid !== '' }
  /** Up to when a channel's lines or a fiber's line are read, by its key or uid. */
  readUpTo(key: string): ReadMark {
    const mine = this.mine.get(key), said = this.marks[key]
    if (!mine) return said ?? UNREAD
    // An undo made here takes back what the daemon has not yet been told of.
    return mine.at === -Infinity ? UNREAD : { here: Math.max(mine.at, said?.here ?? -Infinity), elsewhere: said?.elsewhere }
  }
  /** Up to when a fiber's lines are read, by their own time. */
  readLine(uid: string): number {
    const { here = -Infinity, elsewhere = -Infinity } = this.readUpTo(uid)
    return Math.max(here, elsewhere)
  }
  /** How many marks made here the daemon has failed to take; they stand, and are tried again. */
  get unsaved(): number { return this.writes.unsaved }

  /** Marks a channel's lines that had arrived by `at` read. Reading by sight writes at leisure, as it may move on at once. */
  readChannel(key: string, at: number, leisurely = false): void {
    if (at <= (this.readUpTo(key).here ?? -Infinity)) return
    this.mine.set(key, { at })
    this.writes.add([`read:${key}:${at}`], leisurely ? SIGHT_MS : 0)
    this.changed()
  }

  /**
   * Puts down each fiber's waiting line, all at once here and then in the
   * daemon: it is read up to `at` (`read:<uid>:<ms>`), so it waits on without
   * counting, and one that is a `post`, asking nothing more, is handled too
   * (`clear:<uid>:<ms>`). What it returns takes all of it back.
   */
  putDown(lines: ReadonlyArray<{ uid: string; at: number; post: boolean }>): () => void {
    const keys: string[] = [], undos: string[] = []
    for (const { uid, at, post } of lines) {
      const line = this.waits.get(uid)
      if (post && line?.kind === 'post') keys.push(this.clearKey(uid, line.at))
      this.mine.set(uid, { at })
      keys.push(`read:${uid}:${at}`)
    }
    for (const key of keys) undos.push(`un${key}`)
    this.write(keys)
    return () => this.undo(undos)
  }

  /**
   * The human handles a fiber's line by hand: it stops waiting here at once,
   * and the daemon is told (a `clear:<uid>:<ms>` dismissal at the line's time,
   * which handles that line and no later one). What it returns takes it back.
   */
  clear(uid: string): (() => void) | undefined {
    const line = this.waits.get(uid)
    if (!line) return undefined
    const key = this.clearKey(uid, line.at)
    this.write([key])
    return () => this.undo([`un${key}`])
  }

  private clearKey(uid: string, at: number): string {
    this.cleared.set(uid, { at })
    return `clear:${uid}:${at}`
  }
  private write(keys: readonly string[]): void {
    this.writes.add(keys)
    this.settle()
    this.changed()
  }
  /** Takes marks back (`unclear:`, `unread:`), each voiding the marks of its line made before it, up to its time. */
  private undo(keys: readonly string[]): void {
    for (const key of keys) this.takeBack(key)
    this.write(keys)
  }
  private takeBack(key: string): void {
    const [, verb, uid] = MARK.exec(key)!
    if (verb === 'unclear') this.cleared.delete(uid)
    else this.mine.set(uid, { at: -Infinity })
  }
  /** Marks a page closed before they were saved stand here as they did there. */
  private resume(): void {
    for (const key of this.writes.pending) {
      const [, verb, uid, ms] = MARK.exec(key) ?? []
      if (verb === 'clear') this.cleared.set(uid, { at: Number(ms) })
      else if (verb === 'read') this.mine.set(uid, { at: Number(ms) })
      else if (verb) this.takeBack(key)
    }
  }
  /** Once saved, a mark made here gives way to what the daemon says, which another device may have changed since. */
  private yieldMarks(keys: readonly string[]): void {
    const until = Date.now() + SAVED_MS
    for (const key of keys) {
      const [, verb, uid, ms] = MARK.exec(key) ?? []
      const held = verb?.endsWith('clear') ? this.cleared.get(uid) : verb ? this.mine.get(uid) : undefined
      if (held && held.at === (verb === 'unread' ? -Infinity : Number(ms))) held.until = until
    }
  }

  read(uids: Iterable<string>): void {
    for (const uid of new Set(uids)) {
      const family = this.families.get(uid) ?? this.families.set(uid, fresh(this.reachMs)).get(uid)!
      this.pull(family, `fiber=${encodeURIComponent(uid)}`)
    }
  }

  /** Every family's records in one read (`all=true`), from the newest the board slot holds. */
  readBoard(): void {
    this.pull(this.board ??= fresh(this.reachMs), 'all=true')
  }

  /** Reads what arrived for `family` since the newest record it holds, `which` naming it to the daemon. */
  private pull(family: Family, which: string): void {
    if (family.pending) return
    family.pending = true
    void getDaemonJson<{
      family?: unknown
      records?: BoardRecord[]
      reach_ms?: number
      waiting?: Record<string, Wait>
      read?: Record<string, ReadMark>
      decisions?: Record<string, Record<string, StoredDecision>>
      skeptic?: Record<string, SkepticVerdict>
      superseded_by?: Record<string, string>
    }>(`${this.base}/api/v1/board/family?${which}&since_ms=${family.cursor - OVERLAP_MS}`).then(body => {
      if (typeof body.reach_ms === 'number') this.reachMs = body.reach_ms
      const failed = family.failed, firstLoad = !family.loaded, reach = Date.now() - this.reachMs
      let moved = false
      // Every read the daemon resolves answers for the whole board, so the newest such answer stands; a family it could not resolve says nothing of the rest. The whole board's read always resolves.
      const resolved = body.family != null || family === this.board
      if (resolved) {
        this.lines = new Map(Object.entries(body.waiting ?? {}))
        const read = JSON.stringify(body.read ?? {})
        if (read !== this.readSaid) { this.readSaid = read; this.marks = body.read ?? {}; moved = true }
      }
      if (resolved && body.decisions) {
        const next: Record<string, Record<string, StoredDecision>> = {}
        for (const [uid, entries] of Object.entries(body.decisions)) {
          const clean: Record<string, StoredDecision> = {}
          for (const [id, entry] of Object.entries(entries)) {
            if (entry.choice) clean[id] = entry
          }
          if (Object.keys(clean).length) next[uid] = clean
        }
        if (JSON.stringify(next) !== JSON.stringify(this.decisionMap)) {
          this.decisionMap = next
          moved = true
        }
      }
      if (resolved && body.skeptic) {
        let skChanged = false
        const next: Record<string, SkepticVerdict> = { ...this.skepticMap }
        for (const [uid, verdict] of Object.entries(body.skeptic)) {
          if (!next[uid] || verdict.at >= next[uid].at) {
            if (JSON.stringify(next[uid]) !== JSON.stringify(verdict)) {
              next[uid] = verdict
              skChanged = true
            }
          }
        }
        if (skChanged) { this.skepticMap = next; moved = true }
      }
      if (resolved && body.superseded_by) {
        const merged = { ...this.supersededMap, ...body.superseded_by }
        if (JSON.stringify(merged) !== JSON.stringify(this.supersededMap)) {
          this.supersededMap = merged
          moved = true
        }
      }
      family.loaded = true
      family.failed = false
      for (const record of body.records ?? []) {
        moved ||= !family.records.has(record.id)
        family.records.set(record.id, record)
        if (record.corrects && !this.supersededMap[record.corrects]) {
          this.supersededMap = { ...this.supersededMap, [record.corrects]: record.id }
          moved = true
        }
        family.cursor = Math.max(family.cursor, arrived(record))
      }
      // What fell out of the board's reach leaves with it.
      for (const [id, record] of family.records) if (arrived(record) < reach) { family.records.delete(id); moved = true }
      if (this.settle() || moved || failed || firstLoad) this.changed()
    }, () => {
      const firstLoad = !family.loaded
      family.loaded = true
      if (family.failed && !firstLoad) return
      family.failed = true
      this.changed()
    }).finally(() => { family.pending = false })
  }
}
