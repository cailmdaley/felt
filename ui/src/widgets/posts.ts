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
import { clip, pages, plain, plate, Sheet, type Face, type Frame, type Scene } from './scene.js'

interface Said { item: Item; channel: Channel }

/** A run of words in a line. */
const run = (face: Face, size: number, color: string, words: string): [Face, number, string, string] => [face, size, color, words]
const address = (card: KanbanCard): string => `${card.uid ?? card.id}@${card.originId}`
/** What a line says, a send with no words by its files' names. */
const wordsOf = (item: Item): string =>
  plain(item.text) || (item.files.length ? item.files.map(file => file.basename).join(', ') : plain(item.card.outcome ?? '')) || item.card.name

export function postsScene(
  cards: readonly KanbanCard[], index: ThreadIndex, records: readonly BoardRecord[], waits: Waits,
  o: { frame: Frame; now: number; night: boolean; reachMs: number; dismissed?: readonly string[]; pinned?: ReadonlyMap<string, number>; order?: readonly string[] },
): Scene {
  const { frame, now, night } = o, { w, h } = frame, ink = night ? board.night : board.day
  const channels = composeChannels({ cards, parentOf: card => index.parentOf(card), dismissed: o.dismissed ?? [], pinned: o.pinned ?? new Map(), waits, now })
  const said = channels.flatMap(channel => composeStream({ channel, records, files: [], waits, launches: () => [], now, reachMs: o.reachMs })
    .flatMap((entry): Said[] => entry.kind === 'station' ? [] : [{ item: entry, channel }]))
    .sort((a, b) => b.item.at - a.item.at)
  const loud = railOrder(channels.filter(channel => said.some(each => each.channel === channel)), o.order ?? [])
  const waiting = said.filter(each => each.item.waiting).length
  const scene: Scene = {
    v: 1, size: frame.size, at: now, first: 'all:0', views: {}, grounds: {},
    lock: { count: waiting, word: waiting === 1 ? 'post' : 'posts', lines: said.length ? [...new Set(said.map(each => slug(each.item.card)))].slice(0, 2) : ['No posts yet'] },
  }
  const line = (card: KanbanCard): string => ink(`--kbn-line-${lineHue(card)}`), quiet = ink('--kbn-ink-soft', 0.84), tight = frame.size === 'medium' || frame.size === 'small'

  const post = (sheet: Sheet, { item, channel }: Said, x: number, y: number, width: number, height: number, lines: number): void => {
    const card = item.card, left = x + 30, base = y + 18, kind = kindWord(item), hue = line(card)
    // Its thread's fibre leaves the strand and ends in the post's drop, by the hand that draws Channels' margin.
    const wander = random(item.id), from: Point = [x + 5, y - 6 + 8 * wander()], drop: Point = [x + 18, base - 5]
    const fibre = ribbon(bezier(from, [x + 5 + 3 * wander(), base - 4], [x + 9, base - 6 + 4 * wander()], drop, 7), u => 2.4 - 1.3 * u)
    sheet.put(['fill', fibre, hue])
    if (item.waiting) sheet.disc(drop[0], drop[1], 4.6, ink('--kbn-owed-bright'))
    else sheet.disc(drop[0], drop[1], 3.8, hue)
    sheet.put(['runs', left, base, width - 30 - 38, [
      ['sign 600', 15.5, hue, slug(card)],
      ...(kind ? [run('book 600 italic', 13, ink('--kbn-owed-deep'), kind)] : []),
      ...(channel.misc || channel.name === slug(card) ? [] : [run(tight ? 'sign 600' : 'sign 400', 13, quiet, `#${channel.name}`)]),
    ]])
    sheet.text(x + width, base, 40, tight ? 'mono 600' : 'mono 400', tight ? 13 : 12, quiet, relativeAge(item.at, now, { short: true }), { align: 2 })
    sheet.text(left, base + (tight ? 20 : 19), width - 30, tight ? 'book 600' : 'book 400', tight ? 16 : 14, ink('--kbn-ink-soft'), clip(wordsOf(item), 52 * lines), { lines, lead: tight ? 19 : 17.5 })
    sheet.tap(x - 2, y + 1, width + 4, height - 2, { open: address(card) })
  }
  const paper = (): Sheet => new Sheet(ink('--kbn-parchment')).put(['fade', -12, 0, w + 24, h, ink('--kbn-paper'), ink('--kbn-sheet')])
  const strand = (sheet: Sheet, x: number, from: number, to: number): void => {
    for (const k of [0, 1]) {
      const wander = random(`strand:${k}`), points: Point[] = []
      for (let y = from; y <= to; y += 6) points.push([x + 5 + (k ? 1.6 : -1) + 1.5 * Math.sin(y / (31 + 13 * k) + 6 * wander()), y])
      sheet.put(['fill', ribbon(points, () => 1.1), ink('--kbn-ink-muted', 0.42)])
    }
  }

  if (frame.size === 'small') {
    const sheet = paper(), top = said[0]
    if (top) {
      strand(sheet, 10, 0, h)
      sheet.disc(28, 27, 4.6, top.item.waiting ? ink('--kbn-owed-bright') : line(top.item.card))
      sheet.text(39, 32, w - 39 - 16, 'sign 600', 16, line(top.item.card), slug(top.item.card))
      sheet.fresh = [['text', 39, 50, w - 54, 1, 'mono 600', 13, 16, quiet, relativeAge(top.item.at, now)]]
      sheet.asOf = [39, 50, 0, quiet]
      sheet.text(39, 73, w - 54, 'book 600', 16, ink('--kbn-ink'), clip(wordsOf(top.item), 90), { lines: 4, lead: 19 })
      sheet.tap(8, 8, w - 16, h - 16, { open: address(top.item.card) })
    } else sheet.text(w / 2, h / 2, w - 32, 'book 600', 17, ink('--kbn-ink-soft'), 'No posts yet.', { align: 1 })
    return { ...scene, views: { 'all:0': sheet.view() } }
  }

  const wide = frame.size === 'extraWide', columns = wide ? 2 : 1, medium = frame.size === 'medium'
  const rail = medium ? 0 : 52, head = rail || 10, foot = 10, lines = medium ? 2 : 3, room = h - head - foot, across = (w - 32 - (columns - 1) * 28) / columns
  const fits = Math.floor(room / (medium ? 70 : 78)), high = room / fits
  const shown = loud.slice(0, wide ? 6 : 3)
  const ground = paper()
  for (let c = 0; c < columns; c++) strand(ground, 14 + c * (across + 28), rail ? rail + 2 : 0, h)
  scene.grounds.paper = ground.draw
  const streams = [{ key: 'all', of: said }, ...(rail ? shown.map(channel => ({ key: channel.key, of: said.filter(each => each.channel === channel) })) : [])]
  for (const { key, of } of streams) {
    const split = pages(of, fits * columns)
    split.slice(0, (key === 'all' ? 4 : 2) / columns).forEach((page, at, all) => {
      const sheet = new Sheet(ground.ground)
      sheet.over = 'paper'
      if (rail) channelRail(sheet, key, at, all.length)
      page.forEach((each, i) => post(sheet, each, 14 + Math.floor(i / fits) * (across + 28), head + (i % fits) * high, across, high, lines))
      if (!page.length) sheet.text(w / 2, h / 2, w - 40, 'book 400 italic', 17, ink('--kbn-ink-soft'), 'No posts yet.', { align: 1 })
      // The words drawn last give their place to the picture's age, once it has one.
      const last = sheet.draw.pop()!
      sheet.fresh = [last]
      if (last[0] === 'text') sheet.asOf = [last[1], last[2], last[10] ?? 0, quiet]
      scene.views[`${key}:${at}`] = sheet.view()
    })
  }
  return scene

  /** The channels with something to say, in the rail's own order; the one on show turns its page. */
  function channelRail(sheet: Sheet, on: string, page: number, of: number): void {
    const items = [{ key: 'all', name: 'all', waiting: false }, ...shown], widths = items.map(each => 21 + 7.9 * Math.min(13, each.name.length + Number(each.key !== 'all')) + (each.key === on && of > 1 ? 40 : 0))
    const total = widths.reduce((a, b) => a + b, 0) + 7 * (items.length - 1), k = Math.min(1, (w - 28) / total)
    let x = 14
    items.forEach((each, i) => {
      const here = each.key === on, width = widths[i] * k, turn = here && of > 1 ? `${page + 1}/${of} ›` : ''
      sheet.put(['fill', plate(x, 14, width, 31, 5), here ? ink('--kbn-plate') : ink('--kbn-blank', 0.35)], ['line', plate(x, 14, width, 31, 5), ink(here ? '--kbn-owed-bright' : '--kbn-rule-strong'), here ? 1.1 : 0.8])
      sheet.text(x + 9, 34.5, width - 12 - (turn ? 38 : 0), here ? 'sign 600' : 'sign 400', 13.5, ink(here ? '--kbn-ink' : '--kbn-ink-soft'), each.key === 'all' ? 'All' : `#${each.name}`)
      if (turn) sheet.text(x + width - 7, 33.5, 38, 'mono 600', 12, quiet, turn, { align: 2 })
      else if (each.waiting) sheet.disc(x + width - 7, 20, 3, ink('--kbn-owed-bright'))
      sheet.tap(x, 8, width, 44, { to: here ? of > 1 ? `${on}:${(page + 1) % of}` : undefined : `${each.key}:0` })
      x += width + 7 * k
    })
  }
}
