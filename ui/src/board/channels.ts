import { hasLiveWorker, personName, type KanbanCard } from './KanbanTypes.js'
import { lastActive, unreadWant, wantOf, wantReach, type Waits } from './attention.js'
import { arrived, readBy, type BoardRecord, type ReadMark } from './boardFeed.js'
import type { BoardOption } from './decisions.js'
import { latestSends, type SentFile } from './sentFiles.js'
import { cardNamed, threadState } from './threads.js'

/**
 * One channel: the constitutions a `shuttle.channel` names (a constitution's
 * own, else the nearest one above it), or {@link MISC}, everyone else.
 */
export interface Channel {
  /** `channel:<shuttle.channel, lowercased>`, or {@link MISC}. */
  key: string
  /** A named channel's name, lowercased with hyphens for spaces; `misc` for the catch-all. */
  name: string
  /** Its chair's full name; for the catch-all, what it holds. */
  title: string
  /** The catch-all: drawn at the rail's foot, with no chair to address. */
  misc: boolean
  /** Its chair: whose tapestry it carries and who a reply in it goes to; none for the catch-all. */
  seat?: KanbanCard
  /** The name as its constitutions write it (`The Mill`), which a move to it writes; '' for the catch-all. */
  spelling: string
  /** The constitutions that name it themselves, archived ones too: what archiving it unsets. */
  declarers: KanbanCard[]
  /** Every live constitution in it. */
  members: KanbanCard[]
  /** Its live members whose orchestrator speaks elsewhere: what a move takes, each with the threads under it. */
  heads: KanbanCard[]
  /** Every constitution in it, archived ones too, for resolving what they said. */
  everyone: KanbanCard[]
  /** The uids of the families its live members belong to, each family's top-level; the catch-all's are those of its listed members. */
  families: string[]
  /** When the newest unread wait began, or 0 when there is none. */
  newest: number
  /** Something in it that waits on the human is unread. */
  waiting: boolean
  /** How many of its members wait on the human, unread. */
  owed: number
  /** How many of those are unanswered questions, which stay loud until answered. */
  asks: number
  /** How many wait on the human still, already read. */
  open: number
  /** Its members' latest activity, drafts aside. */
  active: number
  pinned: boolean
  /** When it was taken out of the rail, nothing having begun waiting in it since; 0 when it is not hidden. */
  hidden: number
  /** In the rail: not hidden, and waiting, pinned (never the catch-all), or active within {@link RECENT_MS}. */
  listed: boolean
}

/** The catch-all channel's key, which no `channel:` key can be; a constitution that names `misc` speaks in it. */
export const MISC = 'misc'

/** A channel active within this long stays in the rail. */
export const RECENT_MS = 7 * 86_400_000
/** Files a worker sends this close together are one item. */
export const BURST_MS = 10 * 60_000

/** The dismissal record that unpins a channel: every pin up to `at` stops counting. */
export const unpinKey = (key: string, at: number): string => `pin:${key}:${at}`
/** The dismissal record that takes a channel out of the rail at `at`, until something begins waiting in it later. */
export const hideKey = (key: string, at: number): string => `hide:${key}:${at}`
/** The dismissal record that brings a hidden channel back: every hide up to `at` stops counting. */
export const showKey = (key: string, at: number): string => `show:${key}:${at}`
/** A send's id: the line it is in the stream, whichever item it is drawn in. */
export const sendId = (file: SentFile): string => `file:${file.host ?? ''}:${file.fullPath}:${file.timestamp}`

/** Constitutions a channel speaks for: everything without a verdict. */
const live = (card: KanbanCard): boolean => card.column !== 'tempered' && card.column !== 'composted'
export const fiberOf = (card: KanbanCard): string => card.uid ?? card.id
/** The office a role names: its first path segment. */
export const officeOf = (role: string | undefined): string => role?.split('/')[0] ?? ''

/**
 * Every channel the board holds: the named ones by name, then {@link MISC}.
 * A card speaks in its own `shuttle.channel`, else its orchestrator's, else
 * that of the nearest card filed above it; a card with none anywhere above
 * it, or whose name is `misc`, speaks in the catch-all. A named channel is
 * written as its name, lowercased with hyphens for spaces (`The Mill` is
 * `the-mill`). Something in it waits when a member waits on the human
 * (`wantOf`) and that is unread (`unreadWant`). It is in the rail while a
 * member waits, read or not, or it is pinned,
 * or while a member past its draft was active within {@link RECENT_MS}; the
 * catch-all is never pinned. A pin counts until a later unpin; a hide counts
 * until a later show or a later wait.
 */
export function composeChannels(input: {
  cards: readonly KanbanCard[]
  parentOf: (card: KanbanCard) => KanbanCard | undefined
  dismissed: readonly string[]
  /** Pinned channel keys, each with its latest pin. */
  pinned: ReadonlyMap<string, number>
  /** What waits on the human ({@link BoardFeed.waiting}). */
  waits: Waits
  /** Up to when a fiber's lines are read ({@link BoardFeed.readLine}); omitted, nothing is. */
  readLine?: (uid: string) => number
  /** The board's reach ({@link BoardFeed.reachMs}). */
  reachMs?: number
  now: number
}): Channel[] {
  const { cards, parentOf, dismissed, pinned, now } = input
  const tops = new Map<KanbanCard, KanbanCard>(), named = new Map<KanbanCard, string | null>()
  const topOf = (card: KanbanCard): KanbanCard => {
    let top = tops.get(card)
    if (top) return top
    const parent = parentOf(card)
    top = parent ? topOf(parent) : card
    tops.set(card, top)
    return top
  }
  const byId = new Map<string, KanbanCard>()
  for (const card of cards) if (!byId.has(card.id)) byId.set(card.id, card)
  // Without an orchestrator, the nearest card filed above it: closed ancestors are not orchestrators, but they still name a channel.
  const filedUnder = (card: KanbanCard): KanbanCard | undefined => {
    for (let id = card.id; id.includes('/');) {
      id = id.slice(0, id.lastIndexOf('/'))
      const above = byId.get(id)
      if (above) return above
    }
    return undefined
  }
  const channelOf = (card: KanbanCard): string | null => {
    if (named.has(card)) return named.get(card)!
    named.set(card, null)
    const above = parentOf(card) ?? filedUnder(card)
    const name = card.shuttleChannel?.trim() || (above ? channelOf(above) : null)
    named.set(card, name)
    return name
  }
  const keyOf = (card: KanbanCard): string => {
    const name = channelOf(card)?.toLowerCase()
    return name && name !== MISC ? `channel:${name}` : MISC
  }
  const seen = new Set<string>()
  const groups = new Map<string, { members: KanbanCard[]; everyone: KanbanCard[]; declarers: KanbanCard[] }>()
  for (const card of cards) {
    // A uid names one fiber whichever host serves a copy of it.
    if (card.isCycle || seen.has(fiberOf(card))) continue
    seen.add(fiberOf(card))
    const key = keyOf(card)
    const group = groups.get(key) ?? groups.set(key, { members: [], everyone: [], declarers: [] }).get(key)!
    group.everyone.push(card)
    if (live(card)) group.members.push(card)
    if (card.shuttleChannel?.trim()) group.declarers.push(card)
  }
  // `pin:<key>:<ms>` unpins the pins up to <ms>; `hide:<key>:<ms>` takes it out of the rail until something waits after <ms>;
  // `show:<key>:<ms>` voids the hides up to <ms>.
  const latest: Record<string, Map<string, number>> = { pin: new Map(), hide: new Map(), show: new Map() }
  for (const record of dismissed) {
    const match = /^(pin|hide|show):(.+):(\d+)$/.exec(record)
    const into = match && latest[match[1]]
    if (into) into.set(match[2], Math.max(into.get(match[2]) ?? 0, Number(match[3])))
  }
  const since = (kind: string, key: string): number => latest[kind].get(key) ?? -Infinity
  // The eldest, so a channel keeps its chair however its members' activity moves.
  const eldest = (list: KanbanCard[]): KanbanCard | undefined =>
    [...list].sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || a.id.localeCompare(b.id))[0]
  const channels: Channel[] = []
  for (const [key, { members, everyone, declarers }] of groups) {
    if (!members.length) continue
    const misc = key === MISC
    const inside = (card: KanbanCard): KanbanCard[] => {
      const above: KanbanCard[] = []
      for (let parent = parentOf(card); parent && keyOf(parent) === key; parent = parentOf(parent)) above.push(parent)
      return above
    }
    // The chair is the topmost seat, a standing one only when no other is; without a seat, a top-level; the eldest of those it finds.
    const seats = members.filter(card => card.shuttleSeat && !inside(card).some(above => above.shuttleSeat))
    const heads = members.filter(card => !inside(card).length)
    const seat = misc ? undefined : eldest(seats.filter(card => card.shuttleKind !== 'standing')) ?? eldest(seats) ?? eldest(heads) ?? eldest(members)!
    const wantAt = (card: KanbanCard): number => wantOf(card, input.waits)?.at ?? 0
    const wants = members.flatMap(card => { const want = wantOf(card, input.waits); return want ? [{ card, want }] : [] })
    const unread = wants.filter(({ card, want }) => unreadWant(want, wantReach(card, want, input.waits), input.readLine?.(fiberOf(card)) ?? -Infinity, now - (input.reachMs ?? Infinity)))
    const asks = unread.filter(({ want }) => want.kind === 'ask').length
    const newest = Math.max(0, ...unread.map(({ want }) => want.at))
    const past = members.filter(card => card.column !== 'drafts')
    const active = Math.max(0, ...past.map(lastActive))
    const isPinned = !misc && (pinned.get(key) ?? -Infinity) > since('pin', key)
    const waiting = newest > 0
    const hidden = since('hide', key) > Math.max(since('show', key), newest) ? since('hide', key) : 0
    // The catch-all reads only the families of what in it waits or was recently active: it holds every stray constitution.
    const speaking = misc ? members.filter(card => wantAt(card) > 0 || (card.column !== 'drafts' && now - lastActive(card) <= RECENT_MS)) : members
    const spelling = misc ? '' : eldest(declarers.filter(card => keyOf(card) === key))?.shuttleChannel?.trim() ?? key.slice(8)
    channels.push({
      key, name: misc ? MISC : key.slice(8).replace(/ /g, '-'), title: seat?.name ?? 'Every constitution without a channel', misc, seat, spelling,
      declarers, members, heads, everyone,
      families: [...new Set(speaking.map(card => fiberOf(topOf(card))))],
      newest, waiting, owed: unread.length, asks, open: wants.length - unread.length, active, pinned: isPinned, hidden,
      listed: !hidden && (wants.length > 0 || isPinned || now - active <= RECENT_MS),
    })
  }
  return channels.sort((a, b) => Number(a.misc) - Number(b.misc) || a.name.localeCompare(b.name))
}

/** A stored key of a kind no channel has (`role:<office>`, `fiber:<uid>`): an order, seen mark or last channel keeps none. */
export const bygone = (key: string): boolean => key.startsWith('role:') || key.startsWith('fiber:')

/**
 * Every channel in the human's order: those the order does not name first, as
 * given, then the order's.
 */
export function arranged(channels: readonly Channel[], order: readonly string[]): Channel[] {
  const place = new Map(order.map((key, index) => [key, index]))
  const rank = (channel: Channel): number => place.get(channel.key) ?? -1
  return [...channels].sort((a, b) => rank(a) - rank(b))
}

/** The rail's order: what waits on the human first, the newest wait first, then everything else in the human's order, and the catch-all at the foot. */
export function railOrder(channels: readonly Channel[], order: readonly string[]): Channel[] {
  const all = arranged(channels.filter(channel => !channel.misc), order)
  return [...all.filter(channel => channel.waiting).sort((a, b) => b.newest - a.newest), ...all.filter(channel => !channel.waiting), ...channels.filter(channel => channel.misc)]
}

/**
 * The human's order once the channels `shown` were rearranged among
 * themselves: each place they held in `order` takes the next of them, and
 * every other channel (waiting, hidden or out of the rail) keeps its place.
 */
export function reordered(order: readonly string[], shown: readonly string[]): string[] {
  const moving = new Set(shown)
  let next = 0
  return order.map(key => moving.has(key) ? shown[next++] : key)
}

/** Who a line is for, when it is a person: a label with no fiber or session. */
export const toPerson = (to: BoardRecord['to']): boolean => !!to?.label && !to.fiber && !to.session

/** Something a worker addressed to the human: a question, a post, a close, files sent to them, or a turn that could not start. */
export interface Item {
  kind: 'ask' | 'post' | 'close' | 'file' | 'blocked'
  id: string
  card: KanbanCard
  /** When it was said, by its writer's clock: its place in the stream. */
  at: number
  /** When it reached this daemon: what is new to the reader. */
  arrived: number
  /** Who wrote it, or whom it went to, when that is another person: `from Calum’s agent`, `to Calum`. */
  party?: string
  /** The question, the post, a close's review note, or the files' captions; empty for a closing post (the card's outcome) and for files sent without one. */
  text: string
  /** Its files, a path sent more than once at its newest send. */
  files: SentFile[]
  /** It waits on the human now. */
  waiting: boolean
  /** The human has read it: in sight, or put down by hand. One that waits, waits still. */
  read?: boolean
  /** The life of its thread it was said in, when the stream draws that life as a line. */
  line?: string
  /** Structured choices attached to this line (from `--option` / `--default`). */
  options?: BoardOption[]
  /** Earlier record id superseded by this correction. */
  corrects?: string
  /** Later correcting record id that supersedes this line. */
  supersededBy?: string
}
/** Lines of one thread closer together than this group under one head. */
export const GROUP_MS = 5 * 60_000

/** What a line asks of the human, when it asks anything: a question, a close (for review while waiting, else closed) or a block. A post or a send says nothing the stream does not. */
export const kindWord = (item: Item): string =>
  item.kind === 'close' ? item.waiting && threadState(item.card) === 'to-review' ? 'for review' : 'closed' : { ask: 'asks', post: '', file: '', blocked: 'blocked' }[item.kind]

/** Whether `item` follows `before` in its group: the same thread and writer less than {@link GROUP_MS} later, asking nothing a head would have to say. */
export const groups = (before: Item | undefined, item: Item): boolean =>
  !!before && fiberOf(before.card) === fiberOf(item.card) && before.party === item.party && item.at - before.at < GROUP_MS && !kindWord(item)

/** How a thread's life ended: closed, tempered, discarded, or put to rest. */
export type Ending = 'closed' | 'tempered' | 'discarded' | 'rested'
/**
 * A station on a thread's line, between the items: where a life of the
 * thread starts, a handoff along it (a tick), or where it ends. `line` names
 * the life, `<fiber>:<n>`, which the thread's items on it share.
 */
export interface Station { kind: 'station'; id: string; card: KanbanCard; at: number; what: 'start' | 'tick' | 'end'; end?: Ending; line: string }
export type Entry = Item | Station

/** A close's verdict as the line's terminus. */
const ending = (verdict: string | undefined): Ending => verdict === 'tempered' || verdict === 'discarded' ? verdict : 'closed'
/** Where an entry stands among others at the same time: a start before what it says, an end after. */
const RANK: Readonly<Record<string, number>> = { start: 0, tick: 1, item: 2, end: 3 }
const rank = (entry: Entry): number => RANK[entry.kind === 'station' ? entry.what : 'item']

/** What a line says of the other person in it, if there is one. */
const partyOf = (record: BoardRecord): { party?: string } =>
  record.by?.person ? { party: `from ${record.by.label || personName(record.by.person)}` }
    : record.to?.person ? { party: `${record.kind === 'human' ? 'you ' : ''}to ${personName(record.to.person)}` } : {}

/** The board records that are a fiber's lines, by the item each makes. */
const LINES: Readonly<Record<string, Item['kind']>> = { asked: 'ask', post: 'post', closed: 'close' }

/** What a channel's stream is made of; `files` are the whole fleet's. */
export interface StreamInput {
  channel: Channel
  records: readonly BoardRecord[]
  files: readonly SentFile[]
  /** What waits on the human ({@link BoardFeed.waiting}). */
  waits: Waits
  /** Up to when the channel is read, and each fiber's lines; omitted, nothing is. */
  read?: { channel: ReadMark; line: (uid: string) => number }
  /** Map of superseded record ids -> correcting record ids. */
  supersededBy?: Readonly<Record<string, string>>
  launches: (card: KanbanCard) => readonly number[]
  now: number
  reachMs: number
}

/**
 * A channel's stream, oldest first. Its items are the posts, questions and
 * closes addressed to the human (each carrying the files it attached),
 * published internal posts and substantive closes from any depth in the
 * channel (shown calm with `waiting: false`, carrying their attached files),
 * and the files sent to the human on their own, every send a line and a
 * worker's sends close together one item. A post, question or close waits
 * when the board says it does (`waits`); a member that waits with no such
 * line drawn (an open question, a harness prompt, a turn that could not
 * start, a close for the human's review) is its own waiting item. Every item
 * in the board's reach is drawn, as a channel in Slack holds every message:
 * settling one stops it waiting and leaves it in the scrollback.
 *
 * Between the items, each thread's lives within the board's reach as
 * stations: a life starts at a launch (`launches`) while none is running, is
 * ticked where it was handed off, and ends at its last close before the next
 * start, its terminus shaped by that close's verdict (a close, a mark for the
 * human's review, then a temper are one tempered end), or at a rest while it
 * runs (a seat or a standing run between runs, a stashed constitution), or
 * where the human tempered a standing run or a pulsed seat's session. A launch inside a running life (a resume, a restart) adds
 * nothing. A life whose start is out of reach runs in from the stream's top,
 * as does the life of a thread that said something in reach with none of
 * those there, unless it is closed or at rest; one still running runs out at
 * its foot. An item said within a life is on its
 * line.
 */
export function composeStream(input: StreamInput): Entry[] {
  const { channel, records, waits, launches, now, reachMs } = input
  const reach = now - reachMs
  const named = byRef(channel.everyone)
  // The channel's own sends, picked out once: every channel is given the whole fleet's.
  const files = input.files.filter(file => file.uid && named.has(file.uid))
  const items = new Map<string, Item[]>()
  const say = (item: Item): Item => {
    const list = items.get(fiberOf(item.card)) ?? items.set(fiberOf(item.card), []).get(fiberOf(item.card))!
    list.push(item)
    return item
  }
  // What each thread's line is made of: its launches, handoffs and closes, by fiber.
  const events = new Map<string, LifeEvent[]>()
  const event = (card: KanbanCard, at: number, what: LifeEvent['what'], id: string, verdict?: string): void => {
    const list = events.get(fiberOf(card)) ?? events.set(fiberOf(card), []).get(fiberOf(card))!
    list.push({ at, what, id, verdict })
  }
  // A file a line attached is that line's, not a send of its own: the send of it nearest the line in time.
  const claimed = new Set<SentFile>()
  const attached = (record: BoardRecord): SentFile[] => (record.files ?? []).map(path => {
    const distance = (file: SentFile): number => Math.abs(file.timestamp - record.timestamp)
    const send = files.filter(file => file.fullPath === path && file.uid === record.fiber && distance(file) <= BURST_MS)
      .reduce<SentFile | undefined>((near, file) => near && distance(near) <= distance(file) ? near : file, undefined)
    if (send) claimed.add(send)
    return send ?? { fullPath: path, basename: path.split('/').pop() ?? path, uid: record.fiber, timestamp: record.timestamp, ...record.by?.person && record.originName ? { host: record.originName } : {} }
  })
  for (const record of records) {
    const card = record.fiber ? named.get(record.fiber) : undefined
    if (!card || record.timestamp < reach) continue
    // The human's answer to another person has no conversation to be read in, so the stream says it.
    const kind = record.kind === 'human' && record.to?.person ? 'post' : LINES[record.kind]
    if (record.kind === 'handed_off') event(card, record.timestamp, 'tick', record.id)
    if (record.kind === 'closed') event(card, record.timestamp, 'close', record.id, record.verdict)
    if (record.kind === 'rested') event(card, record.timestamp, 'rest', record.id)
    if (record.kind === 'run_tempered') event(card, record.timestamp, 'temper', record.id)
    if (!kind) continue
    const text = record.text?.trim() ?? ''
    const hasFiles = (record.files?.length ?? 0) > 0
    if (toPerson(record.to)) {
      const attachedFiles = attached(record)
      // A line waits as what its card wants of the human: an open ask stands before a post it made since.
      const want = wantOf(card, waits)
      const waiting = want?.line?.id === record.id
      const displayText = kind === 'close' && text === card.outcome?.trim() ? '' : text
      // If a human-addressed close duplicates an earlier calm internal close's exact text in the same close cycle, replace it and deduplicate merged attachments.
      const list = items.get(fiberOf(card))
      let dupIndex = -1
      if (kind === 'close' && text !== '' && list) {
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].kind === 'close' && list[i].waiting) break
          if (list[i].kind === 'close' && !list[i].waiting && list[i].text === text) { dupIndex = i; break }
        }
      }
      const mergedFiles = dupIndex >= 0
        ? latestSends([...list!.splice(dupIndex, 1)[0].files, ...attachedFiles], file => `${file.host ?? ''}\u0000${file.fullPath}`)
        : attachedFiles
      const supersededBy = input.supersededBy?.[record.id]
      say({
        kind, id: record.id, card, at: record.timestamp, arrived: arrived(record), text: displayText, files: mergedFiles, waiting, ...partyOf(record),
        ...record.options?.length ? { options: record.options } : {},
        ...record.corrects ? { corrects: record.corrects } : {},
        ...supersededBy ? { supersededBy } : {},
      })
    } else if ((kind === 'post' || (kind === 'close' && !record.verdict)) && (text || hasFiles)) {
      const attachedFiles = attached(record)
      const supersededBy = input.supersededBy?.[record.id]
      say({
        kind, id: record.id, card, at: record.timestamp, arrived: arrived(record), text, files: attachedFiles, waiting: false, ...partyOf(record),
        ...record.options?.length ? { options: record.options } : {},
        ...record.corrects ? { corrects: record.corrects } : {},
        ...supersededBy ? { supersededBy } : {},
      })
    }
  }
  for (const card of channel.everyone) {
    for (const at of launches(card)) if (at >= reach) event(card, at, 'launch', `started:${fiberOf(card)}:${at}`)
    const want = wantOf(card, waits)
    if (!want || items.get(fiberOf(card))?.some(item => item.waiting)) continue
    const kind = ({ ask: 'ask', review: 'close', post: 'post', blocked: 'blocked' } as const)[want.kind]
    const text = want.kind === 'review' ? card.reviewMark?.note ?? '' : want.text
    say({ kind, id: `${want.kind}:${fiberOf(card)}:${want.at}`, card, at: want.at, arrived: want.at, text, files: [], waiting: true })
  }
  // Every send is a line; a worker's sends this close together are one item.
  const sends = files.filter(file => file.timestamp >= reach && !claimed.has(file)).sort((a, b) => a.timestamp - b.timestamp)
  for (const file of sends) {
    const card = cardNamed(channel.everyone, file.uid!, file.host ?? '')
    if (!card) continue
    const burst = items.get(fiberOf(card))?.filter(item => item.kind === 'file' && file.timestamp - item.files.at(-1)!.timestamp <= BURST_MS).at(-1)
    if (burst) burst.files.push(file)
    else say({ kind: 'file', id: '', card, at: file.timestamp, arrived: file.timestamp, text: '', files: [file], waiting: false })
  }
  // A file item is named by its first send, and shows a path sent twice in it at its newest.
  const stream: Entry[] = []
  for (const list of items.values()) for (const item of list) {
    if (item.kind === 'file') {
      item.id = sendId(item.files[0])
      item.files = latestSends(item.files, file => `${file.host ?? ''}\u0000${file.fullPath}`)
      item.at = item.arrived = item.files.at(-1)!.timestamp
      item.text = [...new Set(item.files.flatMap(file => file.caption?.trim() || []))].join(' · ')
    }
    item.read = isRead(input, item)
    stream.push(item)
  }
  for (const card of channel.everyone) {
    const lives = livesOf(card, events.get(fiberOf(card)) ?? [])
    // Something said in reach, and no launch, handoff, rest or close there: a life begun before the reach, running unless it has stopped since.
    if (!lives.length && card.status !== 'closed' && card.column !== 'resting' && card.column !== 'roles' && items.has(fiberOf(card))) {
      lives.push({ line: `${fiberOf(card)}:0`, from: -Infinity, to: Infinity, stations: [] })
    }
    stream.push(...lives.flatMap(life => life.stations))
    for (const item of stream) {
      if (item.kind === 'station' || item.card !== card) continue
      const life = lives.find(each => each.from <= item.at && item.at <= each.to)
      if (life) item.line = life.line
    }
  }
  // At one instant, one thread's earlier life comes before its later one: its end, then the next start.
  const life = (entry: Entry): number => Number(entry.line?.slice(entry.line.lastIndexOf(':') + 1) ?? 0)
  return stream.sort((a, b) => a.at - b.at || (a.card === b.card ? life(a) - life(b) : 0) || rank(a) - rank(b) || a.id.localeCompare(b.id))
}

/** Constitutions by what a record or a send may call them: uid or id, the first of each. */
function byRef(cards: readonly KanbanCard[]): Map<string, KanbanCard> {
  const named = new Map<string, KanbanCard>()
  for (const card of cards) for (const ref of [card.uid, card.id]) if (ref && !named.has(ref)) named.set(ref, card)
  return named
}

/**
 * Whether an item is read. One that waits on the human is read only by hand
 * (or answered or judged, when it no longer waits): having it in sight leaves
 * it unread. Any other is read with its channel, or with its fiber's line.
 */
function isRead(input: StreamInput, item: Item): boolean {
  const line = input.read?.line(fiberOf(item.card)) ?? -Infinity
  if (!item.waiting) return item.at <= line || readBy(input.read?.channel ?? {}, item)
  const want = wantOf(item.card, input.waits)
  return !!want && !unreadWant(want, wantReach(item.card, want, input.waits), line, input.now - input.reachMs)
}

/**
 * How many of a channel's items ({@link composeStream}) are unread: those that
 * wait on the human ({@link Channel.owed}) and the rest. Reading any of them
 * never raises either count. The rest are counted only where
 * a record or a send is newer than the channel's mark: a rail of channels read
 * to their ends composes nothing.
 */
export function unreadIn(input: StreamInput): number {
  const { channel, records, files, waits } = input, mark = input.read?.channel ?? {}
  const own = byRef(channel.everyone)
  const fresh = (uid: string | undefined, line: { at: number; arrived: number }): boolean =>
    !!uid && own.has(uid) && !readBy(mark, line) && line.at > (input.read?.line(uid) ?? -Infinity)
  const news = records.some(record => (LINES[record.kind] || record.kind === 'human') && waits.get(record.fiber ?? '')?.id !== record.id && fresh(record.fiber, { at: record.timestamp, arrived: arrived(record) }))
    || files.some(file => fresh(file.uid, { at: file.timestamp, arrived: file.timestamp }))
  return channel.owed + (news ? composeStream(input).filter(entry => entry.kind !== 'station' && !entry.waiting && !entry.read).length : 0)
}

/** The threads running in a channel now: each with a live worker, once per fiber. */
export function runningIn(channel: Channel): KanbanCard[] {
  return [...new Map(channel.everyone.filter(hasLiveWorker).map(card => [fiberOf(card), card])).values()]
}

/** What a thread's line is made of: a launch, a handoff, a close (with its verdict), or a rest. */
interface LifeEvent { at: number; what: 'launch' | 'tick' | 'close' | 'rest' | 'temper'; id: string; verdict?: string }

/** A thread's lives, oldest first: each its stations and the span its items fall in. */
function livesOf(card: KanbanCard, events: readonly LifeEvent[]): Array<{ line: string; from: number; to: number; stations: Station[] }> {
  const lives: Array<{ line: string; from: number; to: number; stations: Station[] }> = []
  let open: (typeof lives)[number] | undefined
  const begin = (from: number, start?: { at: number; id: string }): (typeof lives)[number] => {
    const line = `${fiberOf(card)}:${lives.length}`
    const life = { line, from, to: Infinity, stations: start ? [{ kind: 'station' as const, id: start.id, card, at: start.at, what: 'start' as const, line }] : [] }
    lives.push(life)
    return life
  }
  // A close, a rest or a temper and a launch at one instant: the end comes before the launch starts the next.
  const order = { close: 0, rest: 0, temper: 0, launch: 1, tick: 2 }
  for (const event of [...events].sort((a, b) => a.at - b.at || order[a.what] - order[b.what])) {
    if (event.what === 'launch') { open ??= begin(event.at, event); continue }
    const last = lives.at(-1)
    if (event.what === 'tick') {
      // A handoff with no life running: the life began out of reach.
      if (!open && !last) open = begin(-Infinity)
      if (open) open.stations.push({ kind: 'station', id: event.id, card, at: event.at, what: 'tick', line: open.line })
      continue
    }
    const end = event.what === 'rest' ? 'rested' : event.what === 'temper' ? 'tempered' : ending(event.verdict)
    if (open) {
      open.to = event.at
      open.stations.push({ kind: 'station', id: event.id, card, at: event.at, what: 'end', end, line: open.line })
      open = undefined
    } else if (last) {
      // A rest or a temper with no life running ends nothing: the life ended already keeps its end.
      if (event.what === 'rest' || event.what === 'temper') continue
      // A close after the close (a mark for review, a verdict): the same end, moved to it and shaped as it says.
      Object.assign(last.stations.at(-1)!, { id: event.id, at: event.at, end })
      last.to = event.at
    } else {
      const life = begin(-Infinity)
      life.to = event.at
      life.stations.push({ kind: 'station', id: event.id, card, at: event.at, what: 'end', end, line: life.line })
    }
  }
  return lives
}
