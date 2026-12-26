// Channels on a phone's Home Screen: the newest lines Shuttle's workers wrote
// to the human, each on its thread's own color, and a channel's alone.
import type { Waits } from '../board/attention.js'
import type { BoardRecord } from '../board/boardFeed.js'
import { composeChannels, composeStream, kindWord, railOrder, type Channel, type Item } from '../board/channels.js'
import { bezier, random, ribbon, type Point } from '../board/ink.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { lineHue } from '../board/lineHue.js'
import { slug } from '../board/threadOutline.js'
import type { ThreadIndex } from '../board/threads.js'
import { relativeAge } from '../sdk/civilDay.js'
import { board } from './pigments.js'
import { clip, FINGER, footed, GAP, lastPage, nearest, place, placed, plain, plate, rolled, Sheet, type Face, type Frame, type Leaves, type Lock, type Parts, type Rows, type Subject, type View } from './scene.js'

interface Said { item: Item; channel: Channel }

/** A run of words in a line. */
const run = (face: Face, size: number, color: string, words: string): [Face, number, string, string] => [face, size, color, words]
const address = (card: KanbanCard): string => `${card.uid ?? card.id}@${card.originId}`
/** What a line says, a send with no words by its files' names. */
const wordsOf = (item: Item): string =>
  plain(item.text) || (item.files.length ? item.files.map(file => file.basename).join(', ') : plain(item.card.outcome ?? '')) || item.card.name

/** The list of every channel's posts. */
const ALL = 'all'

export function posts(
  cards: readonly KanbanCard[], index: ThreadIndex, records: readonly BoardRecord[], waits: Waits,
  o: { now: number; night: boolean; reachMs: number; dismissed?: readonly string[]; pinned?: ReadonlyMap<string, number>; order?: readonly string[] },
): Subject {
  const { now, night } = o, ink = night ? board.night : board.day
  const channels = composeChannels({ cards, parentOf: card => index.parentOf(card), dismissed: o.dismissed ?? [], pinned: o.pinned ?? new Map(), waits, now })
  const said = channels.flatMap(channel => composeStream({ channel, records, files: [], waits, launches: () => [], now, reachMs: o.reachMs })
    .flatMap((entry): Said[] => entry.kind === 'station' ? [] : [{ item: entry, channel }]))
    .sort((a, b) => b.item.at - a.item.at)
  const loud = railOrder(channels.filter(channel => said.some(each => each.channel === channel)), o.order ?? [])
  const waiting = said.filter(each => each.item.waiting).length
  const line = (card: KanbanCard): string => ink(`--kbn-line-${lineHue(card)}`), quiet = ink('--kbn-ink-soft', 0.84), foot = (alpha: number): string => ink('--kbn-sheet', alpha)
  return {
    lock: { count: waiting, word: waiting === 1 ? 'post' : 'posts', ...(said[0] ? lockOf(said[0].item) : { head: 'Posts', side: '', body: 'No posts yet', line: 'No posts yet' }) },
    leaves,
  }

  /** The newest post, on the Lock Screen, and how many others wait. */
  function lockOf(item: Item): Omit<Lock, 'count' | 'word'> {
    const name = slug(item.card), more = waiting - (item.waiting ? 1 : 0)
    return { head: name, side: item.at, body: clip(wordsOf(item), 90), line: more ? `${name} and ${more} more` : name }
  }

  function leaves(parts: Parts, { size, w, h }: Frame, at: string): Leaves {
    const small = size === 'small', medium = size === 'medium', wide = size === 'extraWide', tight = small || medium
    const shown = tight ? [] : loud.slice(0, wide ? 6 : 3), streams = new Map([[ALL, said], ...shown.map((channel): [string, Said[]] => [channel.key, said.filter(each => each.channel === channel)])])
    const columns = wide ? 2 : 1, across = (w - 32 - (columns - 1) * 28) / columns, head = tight ? 9 : 52
    const rows: Rows = small
      ? { window: { x: 0, y: 0, w, h }, high: h, fits: 1, back: { x: w - 8 - 2 * FINGER - GAP, y: h - 8 - FINGER, w: FINGER, h: FINGER }, on: { x: w - 8 - FINGER, y: h - 8 - FINGER, w: FINGER, h: FINGER } }
      : footed({ x: 0, y: head, w, h: h - head }, medium ? 99 : 82)
    const lists = [...streams].map(([list, of]) => [list, lastPage(Math.ceil(of.length / columns), rows)] as const)
    const wanted = placed(at), found = lists.find(([list]) => list === wanted.list), first = found ? place(found[0], Math.min(found[1], wanted.page)) : place(ALL, 0)
    return { first, home: place(ALL, 0), near: nearest(lists, first), view }

    function view(name: string): View {
      const { list, page } = placed(name), of = streams.get(list) ?? said, over = new Sheet()
      const roll = of.length ? rolled(parts, over, size, {
        rows, name: list, page, count: Math.ceil(of.length / columns), row: i => row(list, of, i), ink: quiet, ground: foot,
        tap: (i, box) => {
          for (let c = 0; c < columns; c++) {
            const each = of[i * columns + c]
            if (each) over.tap(12 + c * (across + 28), small ? 8 : box.y, across + (small ? w - across - 24 : 8), small ? rows.on.y - 10 : box.h, { open: address(each.item.card) })
          }
        },
      }) : undefined
      if (!of.length) over.text(w / 2, h / 2, w - 40, tight ? 'book 600' : 'book 400 italic', 17, ink('--kbn-ink-soft'), 'No posts yet.', { align: 1 })
      if (!tight) for (const { key, x, width } of tabs(list)) if (key !== list || page) over.tap(x, 8, width, FINGER, { to: place(key, 0) })
      return { ground: ink('--kbn-parchment'), under: under(list), roll, over: over.draw, asOf: [small ? 39 : 44, small ? 109 : h - 17, 0, quiet, foot(1), small ? w - 55 : (page ? rows.back : rows.on).x - 48], taps: over.taps }
    }

    /** Paper, the strand every thread hangs from, and the rail of channels. */
    function under(on: string): string {
      return parts.of(`under:${size}:${on}`, () => {
        const sheet = new Sheet().fade(-12, 0, w + 24, h, ink('--kbn-paper'), ink('--kbn-sheet'))
        for (let c = 0; c < columns; c++) sheet.use(small ? 10 : 14 + c * (across + 28), tight ? 0 : head + 2, parts.of('strand', strand))
        return tight ? sheet.draw : sheet.use(0, 0, parts.of(`rail:${w}:${on}`, () => rail(on))).draw
      })
    }
    /** The channels with something to say, in the rail's own order. */
    function tabs(on: string): Array<{ key: string; words: string; waiting: boolean; x: number; width: number }> {
      const items = [{ key: ALL, words: 'All', waiting: false }, ...shown.map(({ key, name, waiting }) => ({ key, words: `#${name}`, waiting }))]
      const widths = items.map(each => 22 + 7.9 * Math.min(14, each.words.length) + (each.waiting && each.key !== on ? 5 : 0)), gaps = 7 * (items.length - 1), k = Math.min(1, (w - 28 - gaps) / widths.reduce((a, b) => a + b, 0))
      let x = 14
      return items.map((each, i) => { const at = { ...each, x, width: widths[i] * k }; x += at.width + 7; return at })
    }
    function rail(on: string): Sheet['draw'] {
      const sheet = new Sheet()
      for (const { key, words, waiting, x, width } of tabs(on)) {
        const here = key === on
        sheet.put(['fill', plate(x, 14, width, 31, 5), here ? ink('--kbn-plate') : ink('--kbn-blank', 0.35)], ['line', plate(x, 14, width, 31, 5), ink(here ? '--kbn-owed-bright' : '--kbn-rule-strong'), here ? 1.1 : 0.8])
        sheet.text(x + 9, 34.5, width - 14, here ? 'sign 600' : 'sign 400', 13.5, ink(here ? '--kbn-ink' : '--kbn-ink-soft'), words)
        if (waiting && !here) sheet.disc(x + width - 7, 20, 3, ink('--kbn-owed-bright'))
      }
      return sheet.draw
    }

    /** A row of a list: a post, or two side by side. */
    function row(list: string, of: readonly Said[], i: number): string {
      if (columns === 1) return post(of[i])
      return parts.of(`row:${size}:${list}:${i}`, () => of.slice(i * columns, (i + 1) * columns).reduce((sheet, each, c) => sheet.use(c * (across + 28), 0, post(each)), new Sheet()).draw)
    }
    function post(each: Said): string { return parts.of(`post:${each.item.id}:${small ? 'small' : tight ? 'medium' : across}`, () => small ? alone(each) : drawn(each)) }

    /** A post under its thread's name, on a fibre of its thread's color. */
    function drawn({ item, channel }: Said): Sheet['draw'] {
      const sheet = new Sheet(), card = item.card, left = 44, base = 18, right = 14 + across, kind = kindWord(item), hue = line(card)
      hang(sheet, item, 19, [32, base - 5], hue)
      sheet.put(['runs', left, base, right - left - 38, [
        run('sign 600', 15.5, hue, slug(card)),
        ...(kind ? [run('book 600 italic', 13, ink('--kbn-owed-deep'), kind)] : []),
        ...(channel.misc || channel.name === slug(card) ? [] : [run(tight ? 'sign 600' : 'sign 400', 13, quiet, `#${channel.name}`)]),
      ]])
      sheet.text(right, base, 40, tight ? 'mono 600' : 'mono 400', tight ? 13 : 12, quiet, relativeAge(item.at, now, { short: true }), { align: 2 })
      return sheet.text(left, base + (tight ? 20 : 19), right - left, tight ? 'book 600' : 'book 400', tight ? 16 : 14, ink('--kbn-ink-soft'), clip(wordsOf(item), 156), { lines: tight ? 4 : 3, lead: tight ? 19 : 17.5 }).draw
    }
    /** The smallest frame holds one post and its age. */
    function alone({ item }: Said): Sheet['draw'] {
      const sheet = new Sheet(), hue = line(item.card)
      hang(sheet, item, 15, [28, 27], hue)
      return sheet.text(39, 32, w - 55, 'sign 600', 16, hue, slug(item.card)).text(39, 52, w - 55, 'book 600', 16, ink('--kbn-ink'), clip(wordsOf(item), 90), { lines: 4, lead: 19 })
        .text(39, h - 25, 36, 'mono 600', 13, quiet, relativeAge(item.at, now, { short: true })).draw
    }
    /** Its thread's fibre leaves the strand and ends in the post's drop, by the hand that draws Channels' margin. */
    function hang(sheet: Sheet, item: Item, from: number, drop: Point, hue: string): void {
      const wander = random(item.id)
      const fibre = ribbon(bezier([from, 1 + 4 * wander()], [from + 3 * wander(), drop[1] + 1], [drop[0] - 9, drop[1] - 1 + 4 * wander()], drop, 7), u => 2.4 - 1.3 * u)
      sheet.put(['fill', fibre, hue]).disc(drop[0], drop[1], item.waiting ? 4.6 : 3.8, item.waiting ? ink('--kbn-owed-bright') : hue)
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
