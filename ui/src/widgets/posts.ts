// Channels on a phone's Home Screen: the newest lines Shuttle's workers wrote
// to the human, each on its thread's own color.
import type { Waits } from '../board/attention.js'
import type { BoardRecord } from '../board/boardFeed.js'
import { composeChannels, composeStream, kindWord, type Channel, type Item } from '../board/channels.js'
import { bezier, random, ribbon, type Point } from '../board/ink.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { lineHue } from '../board/lineHue.js'
import { slug } from '../board/threadOutline.js'
import type { ThreadIndex } from '../board/threads.js'
import { relativeAge } from '../sdk/civilDay.js'
import { board } from './pigments.js'
import { clip, EDGE, plain, LOCK_WORDS, PAGER, Sheet, STILL, type Face, type Frame, type Lock, type Parts, type Subject, type View } from './scene.js'

interface Said { item: Item; channel: Channel }

/** A run of words in a line. */
const run = (face: Face, size: number, color: string, words: string): [Face, number, string, string] => [face, size, color, words]
const address = (card: KanbanCard): string => `${card.uid ?? card.id}@${card.originId}`
/** What a line says, a send with no words by its files' names. */
const wordsOf = (item: Item): string =>
  plain(item.text) || (item.files.length ? item.files.map(file => file.basename).join(', ') : plain(item.card.outcome ?? '')) || item.card.name

/** The page all of it leads to, but for the posts. */
const PAGE = 'channels'
/** The foot, which leads there and to the other pages, and the most of those. */
const FOOT = 41, PAGES = 20

/** Whether a post waits on the human and is not put down: what the widget counts. */
const unread = (item: Item): boolean => item.waiting && !item.read

export function posts(
  cards: readonly KanbanCard[], index: ThreadIndex, records: readonly BoardRecord[], waits: Waits,
  o: { now: number; night: boolean; reachMs: number; readLine?: (uid: string) => number; dismissed?: readonly string[]; pinned?: ReadonlyMap<string, number> },
): Subject {
  const { now, night } = o, ink = night ? board.night : board.day
  const channels = composeChannels({ cards, parentOf: card => index.parentOf(card), dismissed: o.dismissed ?? [], pinned: o.pinned ?? new Map(), waits, now })
  const said = channels.flatMap(channel => composeStream({ channel, records, files: [], waits, read: { channel: {}, line: o.readLine ?? (() => -Infinity) }, launches: () => [], now, reachMs: o.reachMs })
    .flatMap((entry): Said[] => entry.kind === 'station' ? [] : [{ item: entry, channel }]))
    .sort((a, b) => b.item.at - a.item.at)
  const waiting = said.filter(each => unread(each.item)).length
  // What a thread said twice (a close, and the post that tells of it) takes one place.
  const once = new Set<string>(), told = said.filter(({ item }) => { const key = `${item.card.id} ${wordsOf(item).slice(0, 80)}`; return !once.has(key) && !!once.add(key) })
  const line = (card: KanbanCard): string => ink(`--kbn-line-${lineHue(card)}`), quiet = ink('--kbn-ink-soft', 0.84)
  return {
    lock: { count: waiting, word: waiting === 1 ? 'post' : 'posts', ...(said[0] ? lockOf(said[0].item) : { head: 'Posts', side: '', body: 'No posts yet', line: 'No posts yet', open: PAGE }) },
    places: STILL,
    // The pages after the first go by number.
    knows: place => /^[1-9]\d?$/.test(place),
    view,
  }

  /** The newest post, on the Lock Screen, and how many others wait. */
  function lockOf(item: Item): Omit<Lock, 'count' | 'word'> {
    const name = slug(item.card), more = waiting - (unread(item) ? 1 : 0)
    return { head: name, side: more ? `${more} more` : '', body: clip(wordsOf(item), LOCK_WORDS), line: more ? `${name} and ${more} more` : name, open: address(item.card) }
  }

  function view(parts: Parts, frame: Frame, place: string): View {
    const { size, w, h } = frame, small = size === 'small', tight = small || size === 'medium', columns = size === 'extraWide' ? 2 : 1, across = (w - 32 - (columns - 1) * 28) / columns
    const top = tight ? 9 : 8, room = h - top - FOOT, fits = small ? 1 : Math.floor(room / (tight ? 56 : 77)), high = Math.min(tight ? room : 86, room / fits), many = fits * columns
    const last = Math.min(PAGES, Math.max(1, Math.ceil(told.length / many))) - 1, page = Math.min(Number(place), last), shown = told.slice(page * many, (page + 1) * many), called = (nth: number): string => nth ? String(nth) : ''
    const sheet = new Sheet().fade(-12, 0, w + 24, h, ink('--kbn-paper'), ink('--kbn-sheet'))
    // The last page leads round to the first; the smallest frame has room for that sign alone.
    sheet.pager(frame, FOOT, ink('--kbn-ink'), last ? called((page + 1) % (last + 1)) : undefined, page && !small ? called(page - 1) : undefined)
    // The strand every thread hangs from.
    for (let c = 0; c < columns; c++) sheet.use(small ? 10 : 14 + c * (across + 28), 0, parts.of('strand', strand))
    shown.forEach((each, i) => {
      const x = (i % columns) * (across + 28), y = small ? 0 : top + Math.floor(i / columns) * high
      sheet.use(x, y, parts.of(`post:${each.item.id}:${small ? size : `${across}:${tight}`}`, () => small ? alone(each) : drawn(each)))
      sheet.tap(EDGE + x, Math.max(EDGE, y), across + (columns > 1 ? 14 : 16), (small ? h - FOOT : y + high) - Math.max(EDGE, y), 'open', address(each.item.card))
    })
    if (!said.length) sheet.text(w / 2, h / 2, w - 40, tight ? 'book 600' : 'book 400 italic', 17, ink('--kbn-ink-soft'), 'No posts yet.', { align: 1 })
    return sheet.view(ink('--kbn-parchment'), sheet.rest(frame, PAGE).taps, [small ? 39 : 44, h - 16, w - (small ? 39 : 44) - EDGE - (small ? 1 : 2) * PAGER, quiet, 0], said.length ? foot() : [])

    /** How many posts wait on the pages after this one, and in which channels. */
    function foot(): Sheet['draw'] {
      const sheet = new Sheet()
      const left = told.slice((page + 1) * many).filter(each => unread(each.item)), held = new Map<string, number>(), y = h - 16
      for (const { channel } of left) if (!channel.misc) held.set(channel.name, (held.get(channel.name) ?? 0) + 1)
      const more = left.length ? `${left.length} more` : 'Channels', face = tight ? 'sign 600' : 'sign 400', size = tight ? 14 : 13
      if (small) return sheet.text(39, y, w - 39 - EDGE - PAGER, face, size, quiet, more).draw
      // Only names that stand whole.
      const wide = w - 44 - EDGE - 2 * PAGER
      let room = wide - more.length * 8
      const names = [...held].sort((a, b) => b[1] - a[1]).map(([name, n]) => `#${name} ${n}`).filter(words => (room -= words.length * size * 0.55 + 7) > 0)
      return sheet.put(['runs', 44, y, wide, [run('sign 600', size + 0.5, ink('--kbn-ink-soft'), more), ...names.map(words => run(face, size, quiet, words))]]).draw
    }

    /** A post under its thread's name, on a fibre of its thread's color. */
    function drawn({ item, channel }: Said): Sheet['draw'] {
      const sheet = new Sheet(), card = item.card, left = 44, base = 18, right = 14 + across, name = slug(card), word = kindWord(item), hue = line(card)
      // What kind of post it is stands whole beside the name, or not at all.
      const kind = word && name.length * 8.2 + word.length * 6.5 + 7 < right - left - 38 ? word : ''
      hang(sheet, item, 19, [32, base - 5], hue)
      sheet.put(['runs', left, base, right - left - 38, [
        run('sign 600', 15.5, hue, name),
        ...(kind ? [run('book 600 italic', 13, ink('--kbn-owed-deep'), kind)] : []),
        ...(channel.misc || channel.name === name ? [] : [run(tight ? 'sign 600' : 'sign 400', 13, quiet, `#${channel.name}`)]),
      ]])
      sheet.text(right, base, 40, tight ? 'mono 600' : 'mono 400', tight ? 13 : 12, quiet, relativeAge(item.at, now, { short: true }), { align: 2 })
      return sheet.text(left, base + 18.5, right - left, tight ? 'book 600' : 'book 400', tight ? 16 : 14, ink('--kbn-ink-soft'), clip(wordsOf(item), 156), { lines: tight ? 2 : 3, lead: 17 }).draw
    }
    /** The smallest frame holds one post. */
    function alone({ item }: Said): Sheet['draw'] {
      const sheet = new Sheet(), hue = line(item.card)
      hang(sheet, item, 15, [28, 27], hue)
      return sheet.text(39, 32, w - 55, 'sign 600', 16, hue, slug(item.card)).text(39, 52, w - 55, 'book 600', 16, ink('--kbn-ink'), clip(wordsOf(item), 90), { lines: 4, lead: 19 }).draw
    }
    /** Its thread's fibre leaves the strand and ends in the post's drop, by the hand that draws Channels' margin. */
    function hang(sheet: Sheet, item: Item, from: number, drop: Point, hue: string): void {
      const wander = random(item.id)
      const fibre = ribbon(bezier([from, 1 + 4 * wander()], [from + 3 * wander(), drop[1] + 1], [drop[0] - 9, drop[1] - 1 + 4 * wander()], drop, 7), u => 2.4 - 1.3 * u)
      sheet.put(['fill', fibre, hue]).disc(drop[0], drop[1], unread(item) ? 4.6 : 3.8, unread(item) ? ink('--kbn-owed-bright') : hue)
    }
  }

  /** Two loose fibres down the margin, as long as the tallest frame. */
  function strand(): Sheet['draw'] {
    const sheet = new Sheet()
    for (const k of [0, 1]) {
      const wander = random(`strand:${k}`), points: Point[] = []
      for (let y = 0; y <= 560; y += 7) points.push([5 + (k ? 1.6 : -1) + 1.5 * Math.sin(y / (31 + 13 * k) + 6 * wander()), y])
      sheet.put(['fill', ribbon(points, () => 1.1), ink('--kbn-ink-muted', 0.42)])
    }
    return sheet.draw
  }
}
