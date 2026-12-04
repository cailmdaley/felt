// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { card, settle } from '../testFixtures.js'
import { ThreadIndex } from '../threads.js'
import type { KanbanCard } from '../KanbanTypes.js'
import type { MapFile } from '../family/model.js'
import { disposeFileViewer, resumeFileViewer, suspendFileViewer } from '../FileViewerPanel.js'
import { FamilyPage, type ViewFeeds } from './FamilyPage.js'
import { lastActive } from '../attention.js'
import { instantStamp } from '../../sdk/civilDay.js'
import { brief } from '../elements/time.js'
import { Dock } from './Dock.js'
import { leadVerb, lifecycleVerbsFor, verbSpec } from './lifecycleVerbs.js'
import { offeredVerbs } from './testActs.js'

const now = 1_800_000_000_000, hour = 3_600_000
const when = (back: number): string => new Date(now - back * hour).toISOString()
const root = card({ id: 'hub', createdAt: when(300), status: 'active', shuttleKind: 'oneshot', outcome: 'The hub came to this.', dispatchedAt: when(3), handedOffAt: when(1) })
const asked = card({ id: 'hub/q', name: 'Asked', orchestrator: 'hub', status: 'active', createdAt: when(10), ask: { text: 'Which one?', at: when(1) } })
const idle = card({ id: 'hub/w', name: 'Idle', orchestrator: 'hub', status: 'active', createdAt: when(10), workerState: 'running', runtimePhase: 'waiting', lastActivityAt: now - 2 * hour, outcome: 'Needs a look', sessionUuid: 'session-idle' })
const mid = card({ id: 'hub/mid', name: 'Mid', orchestrator: 'hub', status: 'active', createdAt: when(40), workerState: 'running', runtimePhase: 'working', sessionUuid: 'session-mid', outcome: 'Mid came to this.', shuttleProjectDir: '/p' })
const leaf = card({ id: 'hub/mid/a', name: 'Leaf', orchestrator: 'hub/mid', status: 'active', createdAt: when(20), workerState: 'running', runtimePhase: 'waiting' })
const done = card({ id: 'hub/d', name: 'Done', orchestrator: 'hub', status: 'closed', tempered: true, createdAt: when(50), closedAt: when(5) })
const cards = [root, asked, idle, mid, leaf, done]

const file = (name: string, back: number): MapFile => ({ key: `host:/w/${name}`, name, at: now - back * hour, unread: false })
const sent = [file('new.png', 1), file('mid.md', 2)]
const tapestry = file('tapestry.html', 4)
function feedsWith(over: Partial<ViewFeeds> = {}): ViewFeeds {
  return {
    marks: () => undefined, reach: () => 14 * 86_400_000, files: c => c.id === 'hub/mid' ? sent : [], refresh: vi.fn(),
    lead: async c => c.id === 'hub/mid' ? { ...tapestry, name: 'Tapestry' } : undefined,
    said: c => c.id === 'hub/mid' ? { text: 'Posted the **cut**.', at: now - hour } : undefined,
    open: vi.fn(), link: vi.fn(), view: vi.fn(), seen: vi.fn(), waits: () => new Map(), shuttleBase: '', ...over,
  }
}
function made(at: KanbanCard, over: Partial<ViewFeeds> = {}, known = cards): { page: FamilyPage; feeds: ViewFeeds } {
  const feeds = feedsWith(over)
  const page = new FamilyPage(feeds, vi.fn())
  document.body.append(page.el)
  page.update(at, new ThreadIndex(known), now)
  return { page, feeds }
}
/** Each thread row: its slug (marked ↳ when drawn deep below another) and what it is doing. */
const threads = (page: FamilyPage) => [...page.el.querySelectorAll<HTMLElement>('.ov-thread')].map(row => [`${row.classList.contains('ov-deep') ? '↳ ' : ''}${row.querySelector('.thread-row-slug')!.textContent}`, row.querySelector('.thread-row-doing')!.textContent])
const press = (el: Element, key: string): KeyboardEvent => { const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); el.dispatchEvent(event); return event }

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks() })

describe('a constitution\'s view', () => {
  it('heads with its slug, its time and whether it needs the human, then its threads as rows, what waits first with what it wants, else the newer of what it said and its outcome', () => {
    const { page } = made(root)
    expect(page.el.querySelector('.ov-name')!.textContent).toBe('hub')
    // Quiet, its head is timed from when it last moved, in the elements' one grammar, the instant in full on hover.
    const time = page.el.querySelector<HTMLElement>('.ov-head .ov-time')!
    expect([time.classList.contains('el-time'), time.textContent, time.title]).toStrictEqual([true, brief(lastActive(root), now), instantStamp(lastActive(root))])
    // Working with nothing said, it is timed from its launch.
    const launched = made(card({ ...mid, id: 'solo', orchestrator: undefined, outcome: undefined, dispatchedAt: when(5) }), { said: () => undefined }).page
    expect(launched.el.querySelector('.ov-head .ov-time')!.textContent).toBe('5h')
    expect(page.el.querySelector('.ov-needs')).toBeNull()
    // Each says what it is doing: what it asks, else the newer of what it last said and its outcome, else its turn. Active descendants nest beneath their parent; the tempered thread stands behind the quiet control.
    expect(threads(page)).toStrictEqual([['q', 'Which one?'], ['w', 'Needs a look'], ['mid', 'Posted the cut.'], ['↳ a', 'idle']])
    expect([...page.el.querySelectorAll<HTMLElement>('.ov-thread')].map(row => row.dataset.attention)).toStrictEqual(['waiting', 'working', 'working', 'working'])
    const quiet = page.el.querySelector<HTMLButtonElement>('.ov-quiet')!
    expect(quiet.textContent).toBe('1 quiet')
    quiet.click()
    expect(threads(page).slice(0, 4)).toStrictEqual([['q', 'Which one?'], ['w', 'Needs a look'], ['mid', 'Posted the cut.'], ['↳ a', 'idle']])
    expect(threads(page).map(([slug]) => slug)).toStrictEqual(['q', 'w', 'mid', '↳ a', 'd'])
    expect(page.el.querySelector('.ov-quiet')!.textContent).toBe('hide quiet')
    // A resting thread that waits on the human is never tucked away.
    const rested = card({ id: 'hub/r', name: 'Rested', orchestrator: 'hub', status: 'open', effectiveHorizon: 'stashed', column: 'resting', createdAt: when(30) })
    expect(rested.column).toBe('resting')
    const told = made(root, { waits: () => new Map([['hub/r', { id: 'p', at: now - hour, kind: 'post', text: 'Read this.' }]]) }, [...cards, rested]).page
    expect(threads(told).map(([name]) => name)).toContain('r')
    expect(threads(made(root, {}, [...cards, rested]).page).map(([name]) => name)).not.toContain('r')
    // An outcome written after its last post is what it says.
    const rewrote = made(root, {}, cards.map(each => each === mid ? { ...mid, modifiedAt: new Date(now - 60_000).toISOString() } : each)).page
    const row = rewrote.el.querySelector<HTMLElement>('.ov-thread[data-fiber="hub/mid"]')!
    expect([row.querySelector('.thread-row-doing')!.textContent, row.querySelector('.thread-row-age')!.textContent, row.title]).toStrictEqual(['Mid came to this.', '1m', 'Mid — Mid came to this.'])
    // Active descendants appear nested under their parent.
    expect(page.el.textContent).toContain('a')
  })

  it('lists only the threads that wait on the human or are working; a seat, a standing thread between runs, a draft and a rest join the quiet fold, which opens to them as the same rows', () => {
    const seat = card({ id: 'hub/seat', name: 'Seat', orchestrator: 'hub', status: 'open', column: 'roles', shuttleSeat: true, createdAt: when(30) })
    const weekly = card({ id: 'hub/weekly', name: 'Weekly', orchestrator: 'hub', status: 'active', column: 'resting', shuttleKind: 'standing', createdAt: when(30) })
    const draft = card({ id: 'hub/draft', name: 'Draft', orchestrator: 'hub', status: 'open', column: 'drafts', createdAt: when(30) })
    // A quiet thread with a wait below it stands with what waits.
    const quietParent = card({ id: 'hub/qp', name: 'Quiet parent', orchestrator: 'hub', status: 'open', column: 'drafts', createdAt: when(30) })
    const below = card({ id: 'hub/qp/ask', name: 'Below', orchestrator: 'hub/qp', status: 'active', createdAt: when(10), ask: { text: 'Go?', at: when(1) } })
    const { page } = made(root, {}, [...cards, seat, weekly, draft, quietParent, below])
    expect(threads(page).map(([name]) => name)).toStrictEqual(['q', 'qp', '↳ ask', 'w', 'mid', '↳ a'])
    const quiet = page.el.querySelector<HTMLButtonElement>('.ov-quiet')!
    expect(quiet.textContent).toBe('4 quiet')
    quiet.click()
    expect(threads(page).map(([name]) => name).slice(6).sort()).toStrictEqual(['d', 'draft', 'seat', 'weekly'])
    expect([...page.el.querySelectorAll<HTMLElement>('.ov-thread')].slice(6).every(row => row.classList.contains('thread-row') && row.dataset.attention === 'quiet')).toBe(true)
  })

  it('keeps a quiet thread in the list while a worker below it is working, and lists active workers beneath both quiet and working threads', () => {
    const quietParent = card({ id: 'hub/qp', name: 'Quiet parent', orchestrator: 'hub', status: 'open', column: 'drafts', createdAt: when(30) })
    const working = card({ id: 'hub/qp/run', name: 'Running', orchestrator: 'hub/qp', status: 'active', createdAt: when(10), workerState: 'running', runtimePhase: 'working', sessionUuid: 'session-run' })
    const busy = card({ id: 'hub/qp/run/fit', name: 'Fit', orchestrator: 'hub/qp/run', status: 'active', createdAt: when(5), workerState: 'running', runtimePhase: 'working', sessionUuid: 'session-fit' })
    const { page } = made(root, {}, [...cards, quietParent, working, busy])
    const names = threads(page).map(([name]) => name)
    expect(names.slice(names.indexOf('qp'), names.indexOf('qp') + 3)).toStrictEqual(['qp', '↳ run', '↳ fit'])
    expect(page.el.querySelector('.ov-quiet')!.textContent).toBe('1 quiet')
    page.update(root, new ThreadIndex([...cards, { ...quietParent, status: 'active', workerState: 'running', runtimePhase: 'working', sessionUuid: 'session-qp' }, working, busy]), now)
    expect(threads(page).map(([name]) => name).filter(name => name.startsWith('↳ ') && /run|fit/.test(name))).toStrictEqual(['↳ run', '↳ fit'])
  })

  it('unfolds a quiet thread at the next update once a worker below it starts working', () => {
    const quietParent = card({ id: 'hub/qp', name: 'Quiet parent', orchestrator: 'hub', status: 'open', column: 'drafts', createdAt: when(30) })
    const run = card({ id: 'hub/qp/run', name: 'Running', orchestrator: 'hub/qp', status: 'open', column: 'drafts', createdAt: when(10) })
    const { page } = made(root, {}, [...cards, quietParent, run])
    expect(threads(page).map(([name]) => name)).not.toContain('qp')
    page.update(root, new ThreadIndex([...cards, quietParent, { ...run, status: 'active', column: 'inFlight', workerState: 'running', runtimePhase: 'working', sessionUuid: 'session-run' }]), now)
    expect(threads(page).map(([name]) => name)).toContain('qp')
  })

  it('surfaces orchestratorReview grandchildren beneath a resting parent neutrally, and expanding quiet reveals quiet descendants at every depth', () => {
    const blinding = card({ id: 'hub/blinding', name: 'Blinding', orchestrator: 'hub', status: 'open', column: 'resting', createdAt: when(30) })
    const annulus = card({ id: 'hub/blinding/uniform-vs-annulus-5x2pt', name: 'Uniform vs annulus', orchestrator: 'hub/blinding', status: 'closed', column: 'orchestratorReview', closedAt: when(1), outcome: 'Posterior draws beat the flat box.' })
    const oldDraft = card({ id: 'hub/blinding/old-draft', name: 'Old draft', orchestrator: 'hub/blinding', status: 'open', column: 'drafts', createdAt: when(20) })
    const deepSub = card({ id: 'hub/blinding/uniform-vs-annulus-5x2pt/check', name: 'Deep check', orchestrator: 'hub/blinding/uniform-vs-annulus-5x2pt', status: 'active', column: 'inFlight', createdAt: when(0.5) })
    const { page } = made(root, {}, [...cards, blinding, annulus, oldDraft, deepSub])
    const names = threads(page).map(([name]) => name)
    expect(names).toContain('blinding')
    expect(names).toContain('↳ uniform-vs-annulus-5x2pt')
    expect(names).toContain('↳ check')
    expect(names).not.toContain('↳ old-draft')
    // Neutral attention: orchestratorReview does NOT gain a human-waiting gold badge.
    const annulusRow = page.el.querySelector<HTMLElement>('.ov-thread[data-fiber="hub/blinding/uniform-vs-annulus-5x2pt"]')!
    expect(annulusRow.dataset.attention).toBe('quiet')
    // Real depth indentation: grandchild is depth 1, great-grandchild is depth 2.
    expect(annulusRow.style.getPropertyValue('--ov-depth')).toBe('1')
    expect(page.el.querySelector<HTMLElement>('.ov-thread[data-fiber="hub/blinding/uniform-vs-annulus-5x2pt/check"]')!.style.getPropertyValue('--ov-depth')).toBe('2')
    // Quiet fold counts hidden quiet descendants across every depth (d + old-draft = 2).
    const quiet = page.el.querySelector<HTMLButtonElement>('.ov-quiet')!
    expect(quiet.textContent).toBe('2 quiet')
    quiet.click()
    expect(threads(page).map(([name]) => name)).toContain('↳ old-draft')
  })
  it('says what it last posted, then its tapestry at full width, which unfolds in place and steps on through its sent files; its head unfolds its files there and opens its other pages', async () => {
    const { page, feeds } = made(mid)
    await settle()
    expect(page.el.querySelector('.ov-said-text')!.textContent!.trim()).toBe('Posted the cut.')
    expect(page.el.querySelector('.ov-said-text strong')!.textContent).toBe('cut')
    // Stacked: head, its words, its threads, then the preview.
    expect([...page.el.querySelector('.ov-main')!.children].map(part => part.classList[0])).toStrictEqual(['ov-ink', 'ov-head', 'ov-said', 'ov-threads', 'uf'])
    const cards = [...page.el.querySelectorAll<HTMLButtonElement>('.ov-unfold .uf-card')]
    expect(cards.map(card => card.title)).toStrictEqual(['Expand Tapestry'])
    cards[0].click()
    const bar = (): string[] => [...page.el.querySelectorAll('.uf-bar .uf-name, .uf-bar .uf-count')].map(part => part.textContent!)
    expect(bar()).toStrictEqual(['Tapestry', '1 / 3'])
    press(page.el.querySelector('.uf-page')!, 'ArrowRight')
    expect(bar()).toStrictEqual(['new.png', '2 / 3'])
    // Keys in the unfolded file stay there: ↓ does not jump to the rows.
    press(page.el.querySelector('.uf-page')!, 'ArrowDown')
    expect(document.activeElement).toBe(page.el.querySelector('.uf-page'))
    press(page.el.querySelector('.uf-page')!, 'Escape')
    expect(page.el.querySelector('.uf[data-unfolded]')).toBeNull()
    expect(document.activeElement).toBe(cards[0])
    expect(feeds.open).not.toHaveBeenCalled()
    const parts = [...page.el.querySelectorAll<HTMLElement>('.ov-head .ws-doc-button')].map(button => button.dataset.part)
    expect(parts).toStrictEqual(['constitution', 'tapestry', 'sends', 'edits'])
    // The count lists its files, newest first; a row unfolds its file here.
    page.el.querySelector<HTMLButtonElement>('.ov-head [data-part="sends"]')!.click()
    await settle()
    const rows = [...document.querySelectorAll<HTMLElement>('.kbn-conversation-menu .uf-file-row')]
    expect(rows.map(row => row.dataset.key)).toStrictEqual(sent.map(file => file.key))
    rows[0].closest('button')!.click()
    await settle(); await settle()
    expect(bar()).toStrictEqual(['new.png', '2 / 3'])
    // The tapestry's button unfolds it in the same place, in place of the file; pressed again, it folds.
    const tapestryButton = (): HTMLButtonElement => page.el.querySelector<HTMLButtonElement>('.ov-head [data-part="tapestry"]')!
    tapestryButton().click()
    expect(bar()).toStrictEqual(['Tapestry', '1 / 3'])
    tapestryButton().click()
    expect(page.el.querySelector('.uf[data-unfolded]')).toBeNull()
    // l does the same; the constitution's page still opens in the reader.
    page.openLead(); await settle()
    expect(bar()).toStrictEqual(['Tapestry', '1 / 3'])
    expect(feeds.open).not.toHaveBeenCalled()
    page.el.querySelector<HTMLButtonElement>('.ov-head [data-part="constitution"]')!.click()
    expect(feeds.open).toHaveBeenCalledExactlyOnceWith(mid, 'fiber:local:hub/mid')
  })

  it('unfolds its lead file at once when `unfoldLead` is set, without stealing focus, and keeps a manual fold across repaints', async () => {
    const feeds = feedsWith()
    const page = new FamilyPage(feeds, vi.fn())
    page.unfoldLead = true
    document.body.append(page.el)
    const outside = document.body.appendChild(document.createElement('button'))
    outside.focus()
    page.update(mid, new ThreadIndex(cards), now)
    await settle()
    expect(page.el.querySelector('.ov-unfold')!.hasAttribute('data-unfolded')).toBe(true)
    expect(page.el.querySelector('.uf-bar .uf-name')!.textContent).toBe('Tapestry')
    expect(document.activeElement).toBe(outside)
    // Folding manually is preserved on later repaints for the same constitution.
    page.el.querySelector<HTMLButtonElement>('.uf-fold')!.click()
    expect(page.el.querySelector('.ov-unfold')!.hasAttribute('data-unfolded')).toBe(false)
    page.update(mid, new ThreadIndex(cards), now + 2 * 60_000)
    await settle()
    expect(page.el.querySelector('.ov-unfold')!.hasAttribute('data-unfolded')).toBe(false)
    page.dispose()
  })

  it('keeps its sent-files list current while it is open: a send that arrives takes its row', async () => {
    let files = sent
    const { page } = made(mid, { files: c => c.id === 'hub/mid' ? files : [] })
    await settle()
    page.el.querySelector<HTMLButtonElement>('.ov-head [data-part="sends"]')!.click()
    await settle()
    const rows = (): string[] => [...document.querySelectorAll<HTMLElement>('.kbn-conversation-menu .uf-file-row')].map(row => row.dataset.key!)
    expect(rows()).toStrictEqual(sent.map(each => each.key))
    files = [file('fit.png', 0.5), ...sent]
    page.update(mid, new ThreadIndex(cards), now)
    expect(rows()).toStrictEqual(files.map(each => each.key))
  })

  it('counts the file its strip shows as seen, and only while it is new', async () => {
    const fresh = { ...sent[0], unread: true }
    const { feeds } = made(root, { lead: async () => undefined, files: c => c.id === 'hub' ? [fresh, sent[1]] : [] })
    await settle()
    expect(feeds.seen).toHaveBeenCalledExactlyOnceWith(fresh)
    const quiet = made(mid)
    await settle()
    expect(quiet.feeds.seen).not.toHaveBeenCalled()
  })

  it('says a question it waits on, gold, and leaves no band for words a constitution never said', () => {
    const { page } = made(asked)
    expect(page.el.querySelector('.ov-needs')!.textContent).toBe('asks')
    // A post it waits with needs no word: its words stand below the head.
    expect(made(root, { waits: () => new Map([['hub', { id: 'p', at: now, kind: 'post', text: 'Read this.' }]]) }).page.el.querySelector('.ov-needs')).toBeNull()
    expect(made(idle).page.el.querySelector<HTMLElement>('.ov-said')!.hidden).toBe(true)
  })

  it('draws beneath a thread every thread below it that waits on the human, the post the board names included; its orchestrators stand above it as strips', () => {
    const { page } = made(root, { waits: () => new Map([['hub/mid/a', { id: 'p', at: now - hour, kind: 'post', text: 'The leaf is cut.' }]]) })
    expect(threads(page)).toStrictEqual([['q', 'Which one?'], ['mid', 'Posted the cut.'], ['↳ a', 'The leaf is cut.'], ['w', 'Needs a look']])
    // Its orchestrators, one strip each above it, each in its own identity colour.
    const strips = [...made(leaf).page.el.querySelectorAll<HTMLElement>('.ov-up .ov-ancestor')]
    expect(strips.map(strip => [strip.querySelector('.thread-row-slug')!.textContent, strip.getAttribute('title'), !!strip.dataset.hue, strip.querySelector('.thread-row-doing')!.textContent]))
      .toStrictEqual([['hub', 'hub — The hub came to this.', true, 'The hub came to this.'], ['mid', 'Mid — Posted the cut.', true, 'Posted the cut.']])
  })

  it('opens a thread\'s view from its row, and its orchestrators\' from the heads above it', () => {
    const { page, feeds } = made(leaf)
    expect([...page.el.querySelectorAll('.ov-up .thread-row-slug')].map(el => el.textContent)).toStrictEqual(['hub', 'mid'])
    page.el.querySelector<HTMLElement>('.ov-ancestor')!.click()
    expect(feeds.view).toHaveBeenLastCalledWith(root)
    const top = made(root)
    top.page.el.querySelector<HTMLElement>('.ov-thread[data-fiber="hub/mid"]')!.click()
    expect(top.feeds.view).toHaveBeenLastCalledWith(mid)
  })

  it('lands on its head, moves among the rows by j and k, opens one by Enter, and goes up by h, leaving the page from the top', () => {
    const { page, feeds } = made(mid)
    page.focus()
    // No row looks chosen, and a stray Enter opens nothing.
    expect(document.activeElement).toBe(page.el.querySelector('.ov-head'))
    press(document.activeElement!, 'Enter')
    expect(feeds.view).not.toHaveBeenCalled()
    press(document.activeElement!, 'j')
    expect((document.activeElement as HTMLElement).dataset.fiber).toBe('hub/mid/a')
    press(document.activeElement!, 'Enter')
    expect(feeds.view).toHaveBeenLastCalledWith(leaf)
    press(document.activeElement!, 'k')
    press(document.activeElement!, 'k')
    expect((document.activeElement as HTMLElement).dataset.fiber).toBe('hub')
    press(document.activeElement!, 'h')
    expect(feeds.view).toHaveBeenLastCalledWith(root)
    const top = made(root), leave = vi.fn()
    top.page.leave = leave
    top.page.focus()
    press(document.activeElement!, 'h')
    expect(leave).toHaveBeenCalledOnce()
  })

  it('opens its orchestrator\'s view quietly when pulled down past its top', () => {
    const { page, feeds } = made(mid)
    const scroller = page.el.querySelector('.ws-family-scroll')!
    const wheel = (at: number) => { const event = new WheelEvent('wheel', { deltaY: -50 }); Object.defineProperty(event, 'timeStamp', { value: at }); scroller.dispatchEvent(event) }
    // A scroll's momentum carried up to the top does not pull.
    scroller.scrollTop = 40
    wheel(1000); scroller.scrollTop = 0
    for (let n = 1; n < 6; n++) wheel(1000 + n * 50)
    expect(feeds.view).not.toHaveBeenCalled()
    // A gesture begun at the top does, moving neither Rex nor voice.
    for (let n = 0; n < 3; n++) wheel(2000 + n * 50)
    expect(feeds.view).toHaveBeenLastCalledWith(root, true)
  })

  it('draws its acts in its head, as the lifecycle offers them', async () => {
    const work = { ...mid, shuttleKind: 'oneshot' as const }
    const dock = new Dock('', vi.fn(), vi.fn(), undefined, { onRest: vi.fn() })
    const page = new FamilyPage(feedsWith(), vi.fn(), target => dock.actsFor(target))
    page.update(work, new ThreadIndex([root, work, leaf]), now)
    const offered = lifecycleVerbsFor(work, true), lead = leadVerb(work, offered)
    expect(await offeredVerbs(page.el.querySelector('.ov-tools')!)).toEqual([...lead ? [lead] : [], ...offered.filter(verb => verb !== lead)].map(verb => verbSpec(verb, work).label))
    page.dispose()
  })
})

describe('its frame', () => {
  it('reads and repaints nothing parked, and catches up when selected again', () => {
    const refresh = vi.fn(), { page } = made(root, { refresh })
    const asks = refresh.mock.calls.length
    suspendFileViewer(page.el)
    page.update(root, new ThreadIndex(cards.map(c => c === asked ? { ...asked, id: 'hub/q2' } : c)), now + hour)
    expect(refresh.mock.calls.length).toBe(asks)
    expect(threads(page).map(([name]) => name)).toContain('q')
    resumeFileViewer(page.el)
    expect(threads(page).map(([name]) => name)).toContain('q2')
  })
  it('keeps the focus on its row across a repaint', () => {
    const { page } = made(root)
    page.focus()
    press(document.activeElement!, 'j')
    press(document.activeElement!, 'j')
    expect((document.activeElement as HTMLElement).dataset.fiber).toBe('hub/w')
    page.update(root, new ThreadIndex([...cards, card({ id: 'hub/new', name: 'New', orchestrator: 'hub', status: 'active', ask: { text: 'New?', at: when(0) } })]), now + 120_000)
    expect(threads(page).map(([name]) => name)).toContain('new')
    expect((document.activeElement as HTMLElement).dataset.fiber).toBe('hub/w')
  })
  it('keeps its head, its acts and its thumbnail across a repaint: what has focus there keeps it, and the thumbnail is never moved', async () => {
    const dock = new Dock('', vi.fn(), vi.fn(), undefined, { onRest: vi.fn() })
    const work = { ...mid, shuttleKind: 'oneshot' as const }
    const page = new FamilyPage(feedsWith(), vi.fn(), target => dock.actsFor(target))
    document.body.append(page.el)
    page.update(work, new ThreadIndex([root, work, leaf]), now)
    await settle()
    const head = page.el.querySelector('.ov-head'), thumb = page.el.querySelector('.uf-card')
    const act = page.el.querySelector<HTMLElement>('.ov-tools button:not(.ws-doc-button)')!
    act.focus()
    page.update(work, new ThreadIndex([root, work, leaf]), now + 2 * 60_000)
    await settle()
    expect([page.el.querySelector('.ov-head') === head, page.el.querySelector('.uf-card') === thumb, document.activeElement === act]).toStrictEqual([true, true, true])
    page.el.querySelector<HTMLElement>('.ov-head [data-part="constitution"]')!.focus()
    page.update(work, new ThreadIndex([root, work, leaf]), now + 4 * 60_000)
    expect((document.activeElement as HTMLElement).dataset.part).toBe('constitution')
    page.dispose()
  })
  it('tells its owner when its frame is evicted', () => {
    const disposed = vi.fn(), page = new FamilyPage(feedsWith(), disposed)
    disposeFileViewer(page.el)
    expect(disposed).toHaveBeenCalledOnce()
  })

  it('does not bounce back to open() when follow() receives a .change.json key, and does not auto-unfold .change.json inline', async () => {
    const changeDoc = 'h:/tmp/pr-9.change.json'
    const reportDoc = 'h:/tmp/report.html'
    const open = vi.fn()
    const page = new FamilyPage(feedsWith({
      lead: async () => undefined,
      files: () => [
        { key: changeDoc, name: 'pr-9.change.json', at: now - 60_000, unread: false },
        { key: reportDoc, name: 'report.html', at: now - 120_000, unread: false },
      ],
      open,
    }), vi.fn())
    page.unfoldLead = true
    document.body.append(page.el)
    page.update(mid, new ThreadIndex([root, mid, leaf]), now)
    await settle()

    // Lead is a .change.json: stays folded as a clickable card instead of auto-unfolding inline.
    const unfold = page.el.querySelector<HTMLElement>('.ov-unfold')!
    expect(unfold.hasAttribute('data-unfolded')).toBe(false)
    expect(unfold.querySelector('.uf-card')).not.toBeNull()

    // Clicking the card opens it via feeds.open rather than unfolding inline.
    unfold.querySelector<HTMLButtonElement>('.uf-card')!.click()
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenLastCalledWith(mid, changeDoc)
    expect(unfold.hasAttribute('data-unfolded')).toBe(false)

    // With another file unfolded, follow(changeDoc) must NOT call feeds.open (no bounce back to Reader).
    page.unfoldFile(reportDoc)
    expect(unfold.hasAttribute('data-unfolded')).toBe(true)
    open.mockClear()
    page.follow(changeDoc)
    expect(open).not.toHaveBeenCalled()
    expect(unfold.querySelector<HTMLElement>('.uf-page')!.dataset.key).toBe(reportDoc)

    // unfoldFile(changeDoc) also refuses to unfold a .change.json inline.
    page.unfoldFile(changeDoc)
    expect(unfold.querySelector<HTMLElement>('.uf-page')!.dataset.key).toBe(reportDoc)
    page.dispose()
  })
})
