import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MISC, RECENT_MS, arranged, bygone, composeChannels, composeStream, hideKey, railOrder, reordered, runningIn, sendId, showKey, unpinKey, unreadIn, type Channel, type Entry, type Item } from './channels.js'
import type { BoardRecord, ReadMark, Wait } from './boardFeed.js'
import { card } from './testFixtures.js'
import { ThreadIndex } from './threads.js'
import type { KanbanCard } from './KanbanTypes.js'
import type { SentFile } from './sentFiles.js'

const now = Date.parse('2026-11-14T12:00:00Z'), reachMs = 14 * 86_400_000, minute = 60_000, day = 86_400_000
const at = (minutes: number): string => new Date(now - minutes * minute).toISOString()
const idle = (minutes: number) => ({ status: 'active' as const, workerState: 'running' as const, runtimePhase: 'waiting' as const, lastActivityAt: now - minutes * minute })
const working = (minutes: number) => ({ status: 'active' as const, workerState: 'running' as const, runtimePhase: 'working' as const, lastActivityAt: now - minutes * minute })

// UNIONS: a seated chair with two seated hubs under it, and a thread under a hub that names no channel of its own.
const unions = card({ id: 'pando/unions', uid: 'U', name: 'UNIONS', shuttleChannel: 'UNIONS', shuttleSeat: true, ...idle(30) })
const east = card({ id: 'east-unions', uid: 'N', orchestrator: 'U', shuttleSeat: true, shuttleKind: 'standing', ...working(2) })
const west = card({ id: 'west-unions', uid: 'F', orchestrator: 'U', shuttleSeat: true, ...working(1) })
const modes = card({ id: 'pando/unions/modes', uid: 'W', name: 'n(z) modes', orchestrator: 'F', status: 'active', ask: { text: 'Open the PR?', at: at(20) } })
// Vizier: two seats, one standing and fresher; the oneshot one chairs.
const vizier = card({ id: 'life/vizier', uid: 'Z', name: 'Vizier', shuttleChannel: 'Vizier', shuttleSeat: true, shuttleRole: 'vizier', ...idle(50) })
const post = card({ id: 'loom/email/morning-post', uid: 'P', name: 'Morning post', shuttleChannel: 'Vizier', shuttleSeat: true, shuttleKind: 'standing', ...working(1) })
// Three that name no channel: one in an office, one that waits, one idle for more than a week.
const shear = card({ id: 'shear', uid: 'S', name: 'Cosmic shear', shuttleRole: 'analyst', ...working(5) })
const van = card({ id: 'van', uid: 'R', name: 'Moving house', status: 'active', ask: { text: 'Which van?', at: at(10) } })
const old = card({ id: 'old', uid: 'O', name: 'Old notes', status: 'open', modifiedAt: new Date(now - RECENT_MS - day).toISOString() })

const all = [unions, east, west, modes, vizier, post, shear, van, old]
type Input = Parameters<typeof composeChannels>[0]
function compose(cards: KanbanCard[], over: Partial<Input> = {}): Channel[] {
  const index = new ThreadIndex(cards)
  return composeChannels({ cards, parentOf: card => index.parentOf(card), dismissed: [], pinned: new Map(), waits: new Map(), now, ...over })
}
const named = (channels: Channel[], key: string): Channel => channels.find(channel => channel.key === key)!

describe('composeChannels', () => {
  it('groups by shuttle.channel, inherited through the orchestrator; everything else speaks in misc, at the foot', () => {
    const channels = compose(all)
    expect(channels.map(channel => [channel.key, channel.name, channel.misc, channel.members.map(member => member.id)])).toStrictEqual([
      ['channel:unions', 'unions', false, ['pando/unions', 'east-unions', 'west-unions', 'pando/unions/modes']],
      ['channel:vizier', 'vizier', false, ['life/vizier', 'loom/email/morning-post']],
      [MISC, 'misc', true, ['shear', 'van', 'old']],
    ])
    expect(named(channels, 'channel:unions').families).toStrictEqual(['U'])
    // The catch-all has no chair; it reads the families of what in it waits or was recently active, not the week-old notes.
    const misc = named(channels, MISC)
    expect([misc.seat, misc.spelling, misc.families]).toStrictEqual([undefined, '', ['S', 'R']])
  })

  it('takes a constitution that names misc into the catch-all, however it spells it', () => {
    const odd = card({ id: 'odd', uid: 'M', shuttleChannel: 'Misc', ...working(3) })
    const channels = compose([...all, odd])
    expect(channels.filter(channel => channel.name === 'misc').map(channel => channel.key)).toStrictEqual([MISC])
    expect(named(channels, MISC).members.map(member => member.id)).toContain('odd')
  })

  it('keeps each channel\'s spelling and the constitutions that declare it, closed ones too, for a move to it and its archiving', () => {
    const closed = card({ id: 'life/vizier-old', uid: 'Z0', shuttleChannel: 'Vizier', status: 'closed', column: 'tempered' })
    const vizierChannel = named(compose([...all, closed]), 'channel:vizier')
    expect([vizierChannel.spelling, vizierChannel.declarers.map(each => each.id)]).toStrictEqual(['Vizier', ['life/vizier', 'loom/email/morning-post', 'life/vizier-old']])
    // A thread that inherits it is a member, not a declarer.
    expect(named(compose(all), 'channel:unions').declarers.map(each => each.id)).toStrictEqual(['pando/unions'])
  })

  it('never makes a channel of an office or a lone top-level', () => {
    const errand = card({ id: 'life/errand', uid: 'V', name: 'Errand', shuttleRole: 'vizier', status: 'active', ask: { text: 'Book it?', at: at(3) } })
    const channels = compose([...all, errand])
    expect(channels.map(channel => channel.key)).toStrictEqual(['channel:unions', 'channel:vizier', MISC])
    expect(named(channels, MISC).members.map(member => member.id)).toContain('life/errand')
    expect([bygone('role:analyst'), bygone('fiber:R'), bygone('channel:vizier'), bygone(MISC)]).toStrictEqual([true, true, false, false])
  })

  it('follows the orchestrator link, not where a fiber is filed, and a thread\'s own channel wins', () => {
    // Filed under UNIONS but orchestrated by the vizier: it speaks in Vizier.
    const errand = card({ id: 'pando/unions/errand', uid: 'E', orchestrator: 'Z', status: 'active' })
    const paper = card({ id: 'pando/unions/paper', uid: 'Q', orchestrator: 'U', shuttleChannel: 'SPT', status: 'active' })
    const channels = compose([...all, errand, paper])
    expect(named(channels, 'channel:vizier').members.map(member => member.id)).toContain('pando/unions/errand')
    expect(named(channels, 'channel:spt').members.map(member => member.id)).toStrictEqual(['pando/unions/paper'])
  })

  it('chairs a channel with its topmost seat, a non-standing one first, then the eldest, so its name holds still', () => {
    const channels = compose(all)
    expect(named(channels, 'channel:unions').seat!.id).toBe('pando/unions')
    expect(named(channels, 'channel:vizier').seat!.id).toBe('life/vizier')
    // Without a seat, a top-level, never a thread under it.
    const lone = card({ id: 'lone', uid: 'L', shuttleChannel: 'French', ...working(40) })
    const lesson = card({ id: 'lesson', uid: 'L2', orchestrator: 'L', ...working(1) })
    expect(named(compose([lone, lesson]), 'channel:french').seat!.id).toBe('lone')
    // Two top-levels: the elder chairs, however recently the younger was active.
    const elder = card({ id: 'spt/edfs', uid: 'E1', shuttleChannel: 'SPT', createdAt: at(600), ...idle(300) })
    const younger = card({ id: 'spt/pol', uid: 'E2', shuttleChannel: 'SPT', createdAt: at(60), ...working(1) })
    expect(named(compose([younger, elder]), 'channel:spt').seat!.id).toBe('spt/edfs')
  })

  it('writes a named channel as its name, lowercased with hyphens for spaces, whoever chairs it', () => {
    const mill = card({ id: 'felt', uid: 'M1', name: 'Felt', shuttleChannel: 'The Mill', shuttleSeat: true, ...working(2) })
    const channel = named(compose([mill]), 'channel:the mill')
    expect([channel.name, channel.title, channel.seat]).toStrictEqual(['the-mill', 'Felt', mill])
  })

  it('lists a channel waiting, pinned, or active within a week, the same on every device', () => {
    const quiet = card({ id: 'notes', uid: 'Q1', shuttleChannel: 'Notes', status: 'open', modifiedAt: new Date(now - RECENT_MS - day).toISOString() })
    const listed = (over: Partial<Input> = {}) => compose([...all, quiet], over).filter(channel => channel.listed).map(channel => channel.key)
    expect(listed()).not.toContain('channel:notes')
    expect(listed({ pinned: new Map([['channel:notes', now - 2 * day]]) })).toContain('channel:notes')
    expect(listed({ pinned: new Map([['channel:notes', now - 2 * day]]), dismissed: [unpinKey('channel:notes', now - day)] })).not.toContain('channel:notes')
  })

  it('lists the catch-all only while something in it waits or was recently active, never for a pin or a draft', () => {
    const draft = card({ id: 'trip', uid: 'D', name: 'Check in', column: 'drafts', modifiedAt: at(60) })
    const isListed = (cards: KanbanCard[], over: Partial<Input> = {}) => named(compose(cards, over), MISC).listed
    expect(isListed([old])).toBe(false)
    expect(isListed([old, draft])).toBe(false)
    expect(isListed([old], { pinned: new Map([[MISC, now - day]]) })).toBe(false)
    expect(isListed([old, draft], { waits: new Map([['D', { id: 'd1', at: now - minute }]]) })).toBe(true)
    expect(isListed([old, card({ id: 'bags', uid: 'D2', ...working(5) })])).toBe(true)
    const moving = named(compose(all), MISC)
    expect([moving.waiting, moving.newest, moving.listed]).toStrictEqual([true, now - 10 * minute, true])
  })

  it('leaves out a channel of drafts however recently they were touched, unless it is pinned or something in it waits', () => {
    const draft = card({ id: 'trip', uid: 'D', name: 'Check in', shuttleChannel: 'Travel', column: 'drafts', modifiedAt: at(60) })
    const isListed = (cards: KanbanCard[], over: Partial<Input> = {}) => named(compose(cards, over), 'channel:travel').listed
    expect(isListed([draft])).toBe(false)
    expect(isListed([draft], { pinned: new Map([['channel:travel', now - day]]) })).toBe(true)
    expect(isListed([draft], { waits: new Map([['D', { id: 'd1', at: now - minute }]]) })).toBe(true)
    // A thread under it past its draft lists the channel.
    expect(isListed([draft, card({ id: 'trip/bags', uid: 'D2', orchestrator: 'D', ...working(5) })])).toBe(true)
  })

  it('hides a channel until a later show or something waiting after the hide', () => {
    const hide = (dismissed: string[], cards = all) => named(compose(cards, { dismissed }), MISC)
    expect([hide([]).hidden, hide([]).listed]).toStrictEqual([0, true])
    expect([hide([hideKey(MISC, now - minute)]).hidden, hide([hideKey(MISC, now - minute)]).listed]).toStrictEqual([now - minute, false])
    // Pinned, it is still out of the rail.
    expect(named(compose(all, { dismissed: [hideKey(MISC, now - minute)], pinned: new Map([[MISC, now]]) }), MISC).listed).toBe(false)
    expect(hide([hideKey(MISC, now - 2 * minute), showKey(MISC, now - minute)]).hidden).toBe(0)
    expect(hide([showKey(MISC, now - 2 * minute), hideKey(MISC, now - minute)]).hidden).toBe(now - minute)
    // A wait older than the hide keeps it hidden; one that began after brings it back.
    const asking = (minutes: number) => [...all.filter(each => each !== shear), { ...shear, status: 'active' as const, ask: { text: 'Which mask?', at: at(minutes) } }]
    expect(hide([hideKey(MISC, now - 5 * minute)], asking(10)).hidden).toBe(now - 5 * minute)
    const back = hide([hideKey(MISC, now - 5 * minute)], asking(1))
    expect([back.hidden, back.waiting, back.listed]).toStrictEqual([0, true, true])
  })

  it('waits on what is addressed to the human: an open ask, a harness prompt, a blocked turn or a close for review, never a worker idle at the end of its turn', () => {
    const turns = [
      card({ id: 'idle', uid: 'I1', shuttleChannel: 'idle', ...idle(3) }),
      card({ id: 'blocked', uid: 'I2', shuttleChannel: 'blocked', status: 'active', workerState: 'blocked', lastActivityAt: now - minute }),
      card({ id: 'prompt', uid: 'I3', shuttleChannel: 'prompt', status: 'active', workerState: 'running', runtimePhase: 'attention', lastActivityAt: now - minute }),
      card({ id: 'asking', uid: 'I4', shuttleChannel: 'asking', ...idle(3), ask: { text: 'Which mask?', at: at(4) } }),
      card({ id: 'review', uid: 'I5', shuttleChannel: 'review', status: 'closed', column: 'awaitingReview', closedAt: at(90) }),
    ]
    const waiting = Object.fromEntries(compose(turns).map(channel => [channel.name, channel.waiting && channel.newest]))
    expect(waiting).toStrictEqual({ idle: false, blocked: now - minute, prompt: now - minute, asking: now - 4 * minute, review: now - 90 * minute })
  })

  it('waits where the daemon says a member\'s line waits on the human, and brings a hidden channel back for it', () => {
    const hidden = { dismissed: [hideKey(MISC, now - 60 * minute)] }
    expect(named(compose(all.filter(each => each !== van), hidden), MISC).hidden).toBe(now - 60 * minute)
    const shearDesk = named(compose(all.filter(each => each !== van), { ...hidden, waits: new Map([['S', { id: 's1', at: now - 5 * minute }]]) }), MISC)
    expect([shearDesk.waiting, shearDesk.newest, shearDesk.hidden, shearDesk.listed]).toStrictEqual([true, now - 5 * minute, 0, true])
  })
})

describe('the rail\'s order', () => {
  const keys = (channels: Channel[]) => channels.map(channel => channel.key)
  const spt = card({ id: 'spt', uid: 'T', shuttleChannel: 'SPT', ...working(3) })
  // UNIONS (its thread asks) and misc (the van asks, the newer wait) wait on the human; SPT and Vizier do not.
  const channels = compose([...all, spt])

  it('puts the named channels an order does not name first, as composed, then the order\'s, and leaves the catch-all out of it', () => {
    expect(keys(arranged(channels, []))).toStrictEqual(['channel:spt', 'channel:unions', 'channel:vizier', MISC])
    expect(keys(arranged(channels, ['channel:vizier', 'channel:gone', 'channel:spt']))).toStrictEqual(['channel:unions', MISC, 'channel:vizier', 'channel:spt'])
  })

  it('floats what waits on the human, the newest wait first, above the human\'s order, and keeps the catch-all at the foot', () => {
    expect(channels.filter(channel => channel.waiting).map(channel => [channel.key, channel.newest])).toStrictEqual([['channel:unions', now - 20 * minute], [MISC, now - 10 * minute]])
    expect(keys(railOrder(channels, ['channel:vizier', MISC, 'channel:spt', 'channel:unions']))).toStrictEqual(['channel:unions', 'channel:vizier', 'channel:spt', MISC])
  })

  it('rearranges only the channels shown, every other keeping its place', () => {
    const order = ['channel:unions', 'fiber:R', 'channel:unions', 'fiber:O', 'channel:vizier']
    // Shown: analyst, unions, vizier (fiber:R waits, fiber:O is out of the rail); vizier is dragged to the top.
    expect(reordered(order, ['channel:vizier', 'channel:unions', 'channel:unions'])).toStrictEqual(['channel:vizier', 'fiber:R', 'channel:unions', 'fiber:O', 'channel:unions'])
    expect(reordered(order, [])).toStrictEqual(order)
  })
})

describe('composeStream', () => {
  // cmbx: a chair, a thread that sent a deck twice and posted a plot to the human, one asking its chair, one closed and marked for review, one at work saying nothing.
  const chair = card({ id: 'cmbx', uid: 'C', name: 'cmbx chair', shuttleChannel: 'cmbx', shuttleSeat: true, ...idle(9) })
  const kappa = card({ id: 'cmbx/kappa', uid: 'K', name: 'κ × tSZ', orchestrator: 'C', ...working(4) })
  const mask = card({ id: 'cmbx/mask', uid: 'M', name: 'Mask', orchestrator: 'C', status: 'active', ask: { text: 'Which threshold?', at: at(22) } })
  const cov = card({ id: 'cmbx/cov', uid: 'V', name: 'Covariance', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(48), outcome: 'Validated against 2000 simulations.', reviewMark: { note: 'Validated to 4%.', at: at(47) } })
  const beam = card({ id: 'cmbx/beam', uid: 'B', name: 'Beam', orchestrator: 'C', ...working(2) })
  const channel = named(compose([chair, kappa, mask, cov, beam]), 'channel:cmbx')
  const human = { label: 'Sam' }, up = { fiber: 'C' }
  const record = (id: string, kind: string, fiber: string, minutes: number, over: Partial<BoardRecord> = {}): BoardRecord => ({ id, kind, fiber, by: { fiber }, timestamp: now - minutes * minute, ...over })
  const send = (uid: string, name: string, minutes: number, caption?: string): SentFile => ({ fullPath: `/w/${uid}/${name}`, basename: name, uid, host: 'h', timestamp: now - minutes * minute, caption })
  const records = [
    record('r1', 'post', 'K', 120, { to: up, text: 'First pass.' }),
    record('r2', 'asked', 'M', 22, { to: up, text: 'Which threshold?' }),
    record('r3', 'closed', 'V', 48, { to: up, text: 'Validated against 2000 simulations.' }),
    record('r3m', 'closed', 'V', 47, { to: human, text: 'Validated to 4%.' }),
    record('r4', 'handed_off', 'B', 15),
    record('r5', 'message', 'K', 100, { by: { fiber: 'C' }, to: { fiber: 'K' }, text: 'Use the new beam.' }),
    record('r6', 'human', 'C', 10, { by: human, text: 'Thanks.' }),
    record('r7', 'post', 'K', 30, { to: human, text: 'κ×tSZ at 9σ.', files: ['/w/K/spectrum.svg'] }),
  ]
  const files = [send('K', 'deck.html', 120, 'First pass.'), send('K', 'deck.html', 33, 'The final deck.'), send('K', 'spectrum.svg', 30, '9σ.'), send('C', 'plan.md', 300)]
  const launches = new Map([['K', [now - 60 * minute]], ['B', [now - 35 * minute]]])
  const waits = new Map([['V', { id: 'r3m', at: now - 20 * minute }]])
  const stream = (over: Partial<Parameters<typeof composeStream>[0]> = {}): Entry[] =>
    composeStream({ channel, records, files, waits, launches: card => launches.get(card.uid!) ?? [], now, reachMs, ...over })
  const said = (entries: Entry[]) => entries.map(entry => entry.kind === 'station' ? [entry.card.id, entry.what, ...entry.end ? [entry.end] : []] : [entry.card.id, entry.kind, entry.text, entry.waiting])

  it('holds human-addressed lines and calm internal posts/closes, with its threads\' lives as stations between, oldest first', () => {
    expect(said(stream())).toStrictEqual([
      // Sent without a caption, it says nothing: its file names itself.
      ['cmbx', 'file', '', false],
      // Every send is a line: the deck's first pass, hours before its final one.
      ['cmbx/kappa', 'file', 'First pass.', false],
      // Internal post to its chair appears calm (waiting: false) without creating a human obligation.
      ['cmbx/kappa', 'post', 'First pass.', false],
      ['cmbx/kappa', 'start'],
      // Closed to its chair (calm), then marked for the human's review (waiting), and one end after it.
      ['cmbx/cov', 'close', 'Validated against 2000 simulations.', false],
      ['cmbx/cov', 'close', 'Validated to 4%.', true],
      ['cmbx/cov', 'end', 'closed'],
      ['cmbx/beam', 'start'],
      // The deck, sent alone, at its newest send; then the post to the human, carrying the plot it attached, which is not also a send of its own.
      ['cmbx/kappa', 'file', 'The final deck.', false],
      ['cmbx/kappa', 'post', 'κ×tSZ at 9σ.', false],
      // Asked of its chair, the open question is the card's.
      ['cmbx/mask', 'ask', 'Which threshold?', true],
      ['cmbx/beam', 'tick'],
    ])
    // Each item said within a life is on its line. A thread that said something in reach with no station there runs in from before it,
    // as the chair and the asking mask do; the deck's first pass and early post came before the expert's launch and are on no line.
    expect(stream().flatMap(entry => entry.kind === 'station' ? [] : [[entry.card.id, entry.line]])).toStrictEqual([
      ['cmbx', 'C:0'], ['cmbx/kappa', undefined], ['cmbx/kappa', undefined], ['cmbx/cov', 'V:0'], ['cmbx/cov', 'V:0'], ['cmbx/kappa', 'K:0'], ['cmbx/kappa', 'K:0'], ['cmbx/mask', 'M:0'],
    ])
    // Closed or at rest, such a thread has stopped: it draws no line.
    const stopped = stream({ channel: { ...channel, everyone: channel.everyone.map(each => each === mask ? { ...mask, column: 'resting' as const } : each) } })
    expect(stopped.find(entry => entry.kind !== 'station' && entry.card.id === 'cmbx/mask')?.line).toBeUndefined()
    const post = stream().find(entry => entry.id === 'r7')
    expect(post?.kind === 'post' && post.files.map(file => [file.basename, file.caption])).toStrictEqual([['spectrum.svg', '9σ.']])
  })

  it('draws every send as a line, a worker\'s sends close together as one item with a path sent twice in it at its newest', () => {
    const sends = (over: Partial<Parameters<typeof composeStream>[0]> = {}) => stream({ records: records.filter(each => each.id !== 'r7'), ...over }).flatMap(entry => entry.kind === 'file' && entry.card === kappa ? [[entry.text, entry.files.map(file => file.basename)]] : [])
    expect(sends()).toStrictEqual([['First pass.', ['deck.html']], ['The final deck. · 9σ.', ['deck.html', 'spectrum.svg']]])
    expect(sends({ files: [...files, send('K', 'deck.html', 31, 'The final deck, fixed.')] })).toStrictEqual([['First pass.', ['deck.html']], ['The final deck, fixed. · 9σ.', ['deck.html', 'spectrum.svg']]])
  })

  it('names a file item by its first send, and draws a path sent twice in it once, at its newest send and with the caption it was given', () => {
    const quiet = records.filter(each => each.id !== 'r7'), fixed = send('K', 'deck.html', 31)
    const kappas = stream({ records: quiet, files: [...files, fixed] }).filter((entry): entry is Item => entry.kind === 'file' && entry.card === kappa)
    const burst = kappas.at(-1)!
    expect(burst.id).toBe(sendId(files[1]))
    expect([burst.text, burst.files.map(file => file.timestamp)]).toStrictEqual(['The final deck. · 9σ.', [fixed.timestamp, files[2].timestamp]])
    expect(burst.at).toBe(files[2].timestamp)
  })

  it('gives an attached file the send of it nearest its line in time, leaving an earlier send of it its own line', () => {
    const early = send('K', 'spectrum.svg', 38, 'An early cut.')
    const entries = stream({ files: [early, ...files] })
    const post = entries.find((entry): entry is Item => entry.kind === 'post' && entry.id === 'r7')!
    expect(post.files.map(file => file.timestamp)).toStrictEqual([now - 30 * minute])
    expect(entries.some(entry => entry.kind === 'file' && entry.files.includes(early))).toBe(true)
  })

  it('counts as running the threads with a live worker, once each, whatever the stream holds of their lives', () => {
    // A standing thread between runs, whose last run re-armed it with no rest or close, and a draft: no worker, not running.
    const weekly = card({ id: 'cmbx/weekly', uid: 'W', orchestrator: 'C', status: 'active', shuttleKind: 'standing' })
    const draft = card({ id: 'cmbx/draft', uid: 'D', orchestrator: 'C', status: 'open' })
    // A worker whose life ended at a close it made, still live: running.
    const closer = card({ id: 'cmbx/closer', uid: 'L', orchestrator: 'C', ...working(1), status: 'closed' })
    const all = { ...channel, everyone: [...channel.everyone, weekly, draft, closer, { ...kappa }] }
    expect(runningIn(all).map(each => each.id).sort()).toStrictEqual(['cmbx', 'cmbx/beam', 'cmbx/closer', 'cmbx/kappa'])
  })

  it('keeps out internal asks, human lines, worker-to-worker messages, and bare closes while rendering calm internal posts and substantive closes', () => {
    const entries = stream()
    expect(entries.some(entry => ['r2', 'r5', 'r6'].includes(entry.id) && entry.kind !== 'station')).toBe(false)
    expect(entries.filter(entry => ['r1', 'r3'].includes(entry.id)).map(entry => [entry.id, entry.kind !== 'station' && entry.waiting])).toStrictEqual([['r1', false], ['r3', false]])
    // A bare close to another ends its line without drawing a duplicate item; a temper after it is the same end, shaped as a temper.
    const done = [record('r8', 'closed', 'B', 5, { to: up }), record('r8t', 'closed', 'B', 4, { verdict: 'tempered' })]
    expect(said(stream({ records: [...records, ...done] })).slice(-1)).toStrictEqual([['cmbx/beam', 'end', 'tempered']])
  })

  it('says who wrote another person\'s post and whom the human answered, and names the host that holds a file they sent', () => {
    const theirs = card({ id: 'UID', uid: 'UID', name: 'Mask', path: 'pando/mask', from: 'robin', shuttleChannel: 'Robin', status: 'open', column: 'resting' })
    const robin = named(compose([chair, theirs]), 'channel:robin')
    const writer = { fiber: 'UID', person: 'robin', label: 'Robin Roe’s agent' }
    const received = [
      record('p1', 'post', 'UID', 30, { by: writer, to: human, text: 'The mask is ready.', files: ['/d/received-posts/1/mask.png'], originName: 'h' }),
      record('p2', 'human', 'UID', 20, { by: human, to: { person: 'robin' }, text: 'Thanks, using it.' }),
      record('p3', 'human', 'UID', 15, { by: human, text: 'Said to no one else.' }),
      record('p4', 'post', 'UID', 10, { by: writer, to: human, text: 'One more figure.' }),
    ]
    const items = stream({ channel: robin, records: received, files: [], waits: new Map([['UID', { id: 'p4', at: now - 10 * minute }]]) }).filter((entry): entry is Item => entry.kind !== 'station')
    expect(items.map(item => [item.id, item.kind, item.party, item.waiting])).toStrictEqual([
      ['p1', 'post', 'from Robin Roe’s agent', false], ['p2', 'post', 'you to Robin', false], ['p4', 'post', 'from Robin Roe’s agent', true],
    ])
    expect(items[0].files.map(file => [file.basename, file.host])).toStrictEqual([['mask.png', 'h']])
    // Our own worker's post to them says where it went, and waits on nobody here.
    const sent = stream({ records: [record('s1', 'post', 'K', 3, { to: { person: 'robin' }, text: 'Beam is final.' })], files: [] }).find(entry => entry.id === 's1') as Item
    expect([sent.party, sent.waiting]).toStrictEqual(['to Robin', false])
  })

  it('shows a grandchild close post and attached figure under a resting intermediate without marking the channel waiting, and never swallows files from unrendered records', () => {
    const blinding = card({ id: 'cmbx/blinding', uid: 'BL', name: 'Blinding', orchestrator: 'C', status: 'open', column: 'resting' })
    const annulus = card({ id: 'cmbx/blinding/uniform-vs-annulus-5x2pt', uid: 'AN', name: 'Uniform vs annulus', orchestrator: 'BL', status: 'closed', column: 'orchestratorReview', closedAt: at(10), outcome: 'Posterior draws beat the flat box.' })
    const deepChannel = named(compose([chair, blinding, annulus]), 'channel:cmbx')
    expect(deepChannel.waiting).toBe(false)
    const fig = send('AN', 'uniform-vs-annulus.png', 10, '4-panel comparison')
    const askFig = send('AN', 'debug.png', 20, 'Early check')
    const deepRecords = [
      record('a1', 'asked', 'AN', 20, { to: { fiber: 'BL' }, text: 'Internal ask', files: [askFig.fullPath] }),
      record('c1', 'closed', 'AN', 10, { to: { fiber: 'BL' }, text: 'Posterior draws beat the flat box.', files: [fig.fullPath] }),
      record('c2', 'closed', 'AN', 5, { verdict: 'tempered' }),
    ]
    const entries = composeStream({ channel: deepChannel, records: deepRecords, files: [askFig, fig], waits: new Map(), launches: () => [], now, reachMs })
    const closeItem = entries.find((entry): entry is Item => entry.id === 'c1')!
    expect([closeItem.kind, closeItem.text, closeItem.waiting, closeItem.files.map(f => f.basename)]).toStrictEqual(['close', 'Posterior draws beat the flat box.', false, ['uniform-vs-annulus.png']])
    // Bare verdict does not create a second close item.
    expect(entries.filter(entry => entry.kind === 'close')).toHaveLength(1)
    // File referenced by an unrendered internal ask is NOT swallowed: it stays as a standalone file item.
    expect(entries.some(entry => entry.kind === 'file' && entry.files.some(f => f.basename === 'debug.png'))).toBe(true)
  })

  it('deduplicates an identical-text human close mark across intervening posts and deduplicates shared attachments', () => {
    const cov2 = card({ id: 'cmbx/cov2', uid: 'V2', name: 'Cov2', orchestrator: 'C', column: 'awaitingReview', status: 'closed', closedAt: at(10), outcome: 'Different stored outcome.' })
    const chan = named(compose([chair, cov2]), 'channel:cmbx')
    const fig = send('V2', 'cov.png', 10, 'Plot')
    const recs = [
      record('c1', 'closed', 'V2', 10, { to: up, text: 'Validated to 4%.', files: [fig.fullPath] }),
      record('p1', 'post', 'V2', 9, { to: up, text: 'Added note.' }),
      record('c2', 'closed', 'V2', 8, { to: human, text: 'Validated to 4%.', files: [fig.fullPath] }),
    ]
    const entries = composeStream({ channel: chan, records: recs, files: [fig], waits: new Map([['V2', { id: 'c2', at: now - 8 * minute }]]), launches: () => [], now, reachMs })
    const closes = entries.filter((entry): entry is Item => entry.kind === 'close')
    expect(closes).toHaveLength(1)
    expect([closes[0].id, closes[0].waiting, closes[0].files.map(f => f.basename)]).toStrictEqual(['c2', true, ['cov.png']])
  })

  it('waits where the feed says a question or close waits, else where a card waits', () => {
    // Without a line the daemon names, the card's close for review is its own waiting item beside the calm internal close.
    const review = stream({ records: records.filter(each => each.id !== 'r3m'), waits: new Map() }).find(entry => entry.card === cov && entry.kind === 'close' && entry.waiting)
    expect(review && review.kind !== 'station' && [review.kind, review.text, review.waiting]).toStrictEqual(['close', 'Validated to 4%.', true])
    // A question to the human that the daemon names is the item, not the card's copy of it.
    const asked = [...records, record('r9', 'asked', 'M', 21, { to: human, text: 'Which threshold, 5σ or 3σ?' })]
    const ask = stream({ records: asked, waits: new Map([['M', { id: 'r9', at: now - 21 * minute }]]) }).find(entry => entry.card === mask)
    expect(ask && ask.kind !== 'station' && [ask.id, ask.waiting]).toStrictEqual(['r9', true])
    expect(stream({ files: [...files, send('M', 'mask.svg', 1)] }).find(entry => entry.card === mask)?.kind).toBe('ask')
    // A post the daemon names waits.
    const posted = stream({ waits: new Map<string, Wait>([...waits, ['K', { id: 'r7', at: now - 30 * minute, kind: 'post' }]]) })
    expect(posted.flatMap(entry => entry.kind === 'station' ? [] : [[entry.id, entry.waiting]])).toStrictEqual([
      [expect.any(String), false], [expect.any(String), false], ['r1', false], ['r3', false], ['r3m', true], [expect.any(String), false], ['r7', true], [expect.any(String), true],
    ])
    // A line whose record is not read yet waits.
    const unread = stream({ records: records.filter(each => each.id !== 'r7'), waits: new Map([...waits, ['K', { id: 'r7', at: now - 30 * minute }]]) })
    const kappaItem = unread.find(entry => entry.kind === 'post' && entry.card === kappa && entry.waiting)
    expect(kappaItem && kappaItem.kind !== 'station' && kappaItem.waiting).toBe(true)
  })

  it('keeps every line in scrollback: a post that stops waiting stays, calm', () => {
    const waiting = new Map<string, Wait>([...waits, ['K', { id: 'r7', at: now - 30 * minute, kind: 'post' }]])
    const lines = (over: Partial<Parameters<typeof composeStream>[0]>) => stream(over).flatMap(entry => entry.kind === 'station' ? [] : [[entry.id, entry.waiting]])
    const before = lines({ waits: waiting }), after = lines({ waits })
    expect(after.map(([id]) => id)).toStrictEqual(before.map(([id]) => id))
    expect(before.find(([id]) => id === 'r7')).toStrictEqual(['r7', true])
    expect(after.find(([id]) => id === 'r7')).toStrictEqual(['r7', false])
  })

  it('leaves a closing post to the card\'s outcome rather than its words', () => {
    const closed = card({ ...cov, id: 'cmbx/cov', reviewMark: undefined, orchestrator: undefined, shuttleChannel: 'cmbx' })
    const lone = named(compose([chair, closed]), 'channel:cmbx')
    const item = stream({ channel: lone, records: [record('c1', 'closed', 'V', 40, { to: human, text: 'Validated against 2000 simulations.' })], waits: new Map([['V', { id: 'c1', at: now - 40 * minute }]]) }).find(entry => entry.card === closed)
    expect(item && item.kind !== 'station' && [item.kind, item.text, item.waiting]).toStrictEqual(['close', '', true])
  })

  it('judges what is new by when it arrived here, and leaves what fell out of the board\'s reach', () => {
    const late = record('r11', 'asked', 'M', 30, { to: human, text: 'Which threshold?', received_at: now - minute })
    const item = stream({ records: [late], waits: new Map([['M', { id: 'r11', at: now - 30 * minute }]]) }).find(entry => entry.card === mask)
    expect(item && item.kind !== 'station' && [item.at, item.arrived]).toStrictEqual([now - 30 * minute, now - minute])
    expect(said(stream({ reachMs: 40 * minute })).map(entry => entry[0])).not.toContain('cmbx')
  })
})

describe('what waits on the human, as live channels hold it', () => {
  // SPT on the live board: its paper chair and a thread both idle at the end of their turns, nothing asked, nothing for review.
  const paper = card({ id: 'spt/paper', uid: 'SP', name: 'Polarization paper', shuttleChannel: 'SPT', shuttleSeat: true, ...idle(40) })
  const bins = card({ id: 'spt/paper/bins', uid: 'SB', name: 'Bin correlations', orchestrator: 'SP', ...idle(12) })
  // UNIONS beside it: a thread closed for review.
  const review = card({ id: 'pando/unions/review', uid: 'UR', name: 'Covariance', orchestrator: 'U', column: 'awaitingReview', closedAt: at(30), reviewMark: { note: 'Validated.', at: at(30) } })

  it('neither marks nor floats a channel whose workers are only idle, and keeps it hidden when one goes idle after the hide', () => {
    const channels = compose([unions, review, paper, bins])
    expect(channels.map(channel => [channel.name, channel.waiting])).toStrictEqual([['spt', false], ['unions', true]])
    expect(railOrder(channels, ['channel:spt', 'channel:unions']).map(channel => channel.name)).toStrictEqual(['unions', 'spt'])
    const hidden = named(compose([unions, review, paper, bins], { dismissed: [hideKey('channel:spt', now - 60 * minute)] }), 'channel:spt')
    expect([hidden.hidden, hidden.listed]).toStrictEqual([now - 60 * minute, false])
  })
})

describe('a channel\'s key', () => {
  it('takes the channel filed above a thread whose ancestors are closed or absent', () => {
    // The Lightcone desk is tempered; its live thread, under ancestors closed or absent, has no orchestrator.
    const lightcone = card({ id: 'lc/desk', uid: 'LD', name: 'Lightcone desk', shuttleChannel: 'Lightcone', shuttleRole: 'lightcone-desk', column: 'tempered', status: 'closed' })
    const glass = card({ id: 'lc/desk/paper-ii/run/glass-mocks', uid: 'G', name: 'Glass mocks', ...working(3) })
    const unit = card({ id: 'lc/desk/unit-tests', uid: 'T', name: 'Unit tests', status: 'open' })
    const near = card({ id: 'lc/desktop', uid: 'X', name: 'Not under the desk', ...working(3) })
    const channels = compose([lightcone, glass, unit, near])
    expect(named(channels, 'channel:lightcone').members.map(member => member.id)).toStrictEqual(['lc/desk/paper-ii/run/glass-mocks', 'lc/desk/unit-tests'])
    // Its chair is its live member: the tempered desk speaks for no one.
    expect(named(channels, 'channel:lightcone').seat!.id).toBe('lc/desk/paper-ii/run/glass-mocks')
    expect(named(channels, 'channel:lightcone').name).toBe('lightcone')
    expect(named(channels, MISC).members.map(member => member.id)).toStrictEqual(['lc/desktop'])
  })
})

describe('a thread\'s lives', () => {
  const hub = card({ id: 'pando/unions', uid: 'U', name: 'UNIONS', shuttleChannel: 'UNIONS', shuttleSeat: true, ...idle(1) })
  const thread = card({ id: 'pando/unions/bring-425', uid: 'T', name: 'Bring 425', orchestrator: 'U', ...working(1) })
  const channel = named(compose([hub, thread]), 'channel:unions')
  const record = (id: string, kind: string, fiber: string, minutes: number, over: Partial<BoardRecord> = {}): BoardRecord => ({ id, kind, fiber, by: { fiber }, timestamp: now - minutes * minute, ...over })
  const stations = (records: BoardRecord[], launches: Record<string, number[]>) =>
    composeStream({ channel, records, files: [], waits: new Map(), launches: each => (launches[each.uid!] ?? []).map(minutes => now - minutes * minute), now, reachMs })
      .flatMap(entry => entry.kind === 'station' ? [[entry.card.uid, entry.what, entry.line, ...entry.end ? [entry.end] : []]] : [])

  it('starts once per run however often its session is resumed, ticks a handoff, and starts again only after it ended', () => {
    // The hub as the board read it on 16 Nov: launched, resumed and resumed again, handed off, closed, launched again.
    expect(stations([record('h1', 'handed_off', 'U', 200), record('c1', 'closed', 'U', 100, { to: { label: 'Cail' } })], { U: [300, 260, 259, 240, 199, 30] })).toStrictEqual([
      ['U', 'start', 'U:0'], ['U', 'tick', 'U:0'], ['U', 'end', 'U:0', 'closed'], ['U', 'start', 'U:1'],
    ])
  })

  it('ends a life before a launch at the same instant starts the next', () => {
    expect(stations([record('c1', 'closed', 'T', 50, { to: { fiber: 'U' } })], { T: [80, 50] })).toStrictEqual([
      ['T', 'start', 'T:0'], ['T', 'end', 'T:0', 'closed'], ['T', 'start', 'T:1'],
    ])
  })

  it('runs in from the stream\'s top when its start is out of reach, and ends where its last verdict came', () => {
    expect(stations([record('h1', 'handed_off', 'T', 50), record('c1', 'closed', 'T', 40, { to: { fiber: 'U' } }), record('c2', 'closed', 'T', 39, { verdict: 'discarded' })], {})).toStrictEqual([
      ['T', 'tick', 'T:0'], ['T', 'end', 'T:0', 'discarded'],
    ])
  })

  it('ends a life at a rest, which a later launch follows with a new one; a rest after an end moves nothing', () => {
    // A seat between runs: launched, rested, launched again and still running.
    expect(stations([record('r1', 'rested', 'U', 100)], { U: [200, 30] })).toStrictEqual([
      ['U', 'start', 'U:0'], ['U', 'end', 'U:0', 'rested'], ['U', 'start', 'U:1'],
    ])
    expect(stations([record('c1', 'closed', 'T', 60, { to: { fiber: 'U' } }), record('r1', 'rested', 'T', 50)], { T: [80] })).toStrictEqual([
      ['T', 'start', 'T:0'], ['T', 'end', 'T:0', 'closed'],
    ])
  })

  it('ends a life where its run or session was tempered, and the next launch starts a new one', () => {
    // A pulsed seat: launched, its session tempered, launched fresh at its next tick.
    expect(stations([record('t1', 'run_tempered', 'U', 100)], { U: [200, 30] })).toStrictEqual([
      ['U', 'start', 'U:0'], ['U', 'end', 'U:0', 'tempered'], ['U', 'start', 'U:1'],
    ])
    expect(stations([record('c1', 'closed', 'T', 60, { to: { fiber: 'U' } }), record('t1', 'run_tempered', 'T', 50)], { T: [80] })).toStrictEqual([
      ['T', 'start', 'T:0'], ['T', 'end', 'T:0', 'closed'],
    ])
  })
})

// The rail counts without composing where nothing is newer than the mark; the stream drawn is the oracle.
it('counts a channel\'s unread as its stream does, whatever arrived and whenever it was last read', () => {
  const members = [unions, east, modes, van], minutes = fc.integer({ min: 0, max: 60 }).map(n => n * 4)
  const uid = fc.constantFrom(...members.map(each => each.uid!), 'elsewhere')
  const line = fc.record({
    kind: fc.constantFrom('post', 'asked', 'closed', 'handed_off', 'human', 'rested'), fiber: uid, ago: minutes, lag: minutes,
    text: fc.constantFrom('', 'done', 'fits'), human: fc.boolean(), verdict: fc.constantFrom(undefined, 'tempered'), file: fc.constantFrom(undefined, '/a.png', '/b.png'),
  })
  const send = fc.record({ uid, ago: minutes, path: fc.constantFrom('/a.png', '/b.png') })
  fc.assert(fc.property(fc.array(line, { maxLength: 8 }), fc.array(send, { maxLength: 8 }), fc.option(minutes), fc.option(minutes), fc.option(minutes), fc.dictionary(uid, minutes), uid, (lines, sent, waited, here, elsewhere, put, next) => {
    const records = lines.map((each, n): BoardRecord => ({
      id: `r${n}`, kind: each.kind, fiber: each.fiber, by: { fiber: each.fiber }, originName: 'local', text: each.text, verdict: each.verdict,
      timestamp: now - (each.ago + each.lag) * minute, received_at: now - each.ago * minute, ...each.human ? { to: { label: 'human' } } : {}, ...each.file ? { files: [each.file] } : {},
    } as BoardRecord))
    const files = sent.map((each): SentFile => ({ fullPath: each.path, basename: each.path.slice(1), uid: each.uid, host: 'local', timestamp: now - each.ago * minute }))
    const waits = new Map<string, Wait>(waited === null ? [] : [['U', { id: 'w', at: now - waited * minute, kind: 'post' } as Wait]])
    const time = (ago: number | null) => ago === null ? undefined : now - ago * minute
    const count = (lineRead: (uid: string) => number, channelRead: ReadMark) => {
      const channel = { ...compose([unions, east, modes], { waits, readLine: lineRead, reachMs })[0], everyone: members }
      const input = { channel, records, files, waits, read: { channel: channelRead, line: lineRead }, launches: () => [], now, reachMs }
      const stream = composeStream(input).filter((entry): entry is Item => entry.kind !== 'station')
      expect(unreadIn(input)).toBe(channel.owed + stream.filter(entry => !entry.read && !entry.waiting).length)
      return [channel.owed, unreadIn(input) - channel.owed]
    }
    const readLine = (uid: string): number => time(put[uid] ?? null) ?? -Infinity, mark = { here: time(here), elsewhere: time(elsewhere) }
    const before = count(readLine, mark)
    // Putting one line down, or reading the channel through, never raises either count.
    for (const after of [count(uid => uid === next ? now : readLine(uid), mark), count(readLine, { ...mark, here: now })]) after.forEach((each, kind) => expect(each).toBeLessThanOrEqual(before[kind]))
    // Both together leave only unanswered questions loud (here `modes`), and zero calm unread.
    expect(count(() => now, { here: now })).toStrictEqual([1, 0])
  }))
})
