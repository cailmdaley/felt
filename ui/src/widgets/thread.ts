// A thread opened inside a widget: what it says of itself and the last it
// wrote, one step in from the place that named it. Its head leads on to Rex.
import type { BoardRecord } from '../board/boardFeed.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { slug } from '../board/threadOutline.js'
import { turnOf } from '../board/turn.js'
import { relativeAge } from '../sdk/civilDay.js'
import { board } from './pigments.js'
import { clip, EDGE, plain, Sheet, type Frame, type Subject, type Tap, type View } from './scene.js'

/** Between the place a finger came from and the thread it opened there. */
const IN = '>'
const SAID: Readonly<Record<string, string>> = { post: 'wrote', asked: 'asks', closed: 'closed with' }
/** How high the head is, which is a finger's. */
const HEAD = 52

/** `shown`, where a tap on a thread opens the thread in the widget instead of in Rex. */
export function withThreads(shown: Subject, cards: readonly KanbanCard[], records: readonly BoardRecord[], o: { now: number; night: boolean }): Subject {
  const { now } = o, ink = o.night ? board.night : board.day, known = new Map(cards.map(card => [`${card.uid ?? card.id}@${card.originId}`, card]))
  const split = (place: string): [from: string, thread: string] | null => { const at = place.lastIndexOf(IN); return at < 0 ? null : [place.slice(0, at), place.slice(at + 1)] }
  const stands = (place: string): boolean => shown.places.includes(place) || shown.knows?.(place) === true
  return {
    ...shown,
    knows: place => { const inside = split(place); return inside ? stands(inside[0]) && known.has(inside[1]) : stands(place) },
    ahead: place => !!split(place) || shown.ahead?.(place) !== false,
    view(parts, frame, place) {
      const inside = split(place)
      if (inside) return thread(frame, known.get(inside[1])!, ...inside)
      const view = shown.view(parts, frame, place)
      return { ...view, taps: view.taps.map((tap): Tap => tap[0] === 'open' && known.has(tap[5]) ? ['on', tap[1], tap[2], tap[3], tap[4], `${place}${IN}${tap[5]}`] : tap) }
    },
  }

  function thread(frame: Frame, card: KanbanCard, from: string, where: string): View {
    const { size, w, h } = frame, small = size === 'small', tight = small || size === 'medium', soft = ink('--kbn-ink-soft'), quiet = ink('--kbn-ink-soft', 0.84), left = small ? 16 : 18, wide = w - 2 * left
    const sheet = new Sheet().fade(-12, 0, w + 24, h, ink('--kbn-sheet'), ink('--kbn-parchment')).rect(-12, 0, w + 24, HEAD, ink('--kbn-parchment')).rule(-12, HEAD, w + 24, ink('--kbn-rule-strong')), turn = turnOf(card)
    sheet.put(['line', 'M26 21l-5.5 5.5l5.5 5.5', ink('--kbn-ink'), 2]).tap(EDGE, EDGE, 44, 44, 'back', from)
    sheet.text(small ? 38 : 46, 31, w - (small ? 66 : 80), 'mono 600', small ? 13 : 15, ink('--kbn-ink'), slug(card)).onward(w - 20, 26.5, ink('--kbn-owed-deep')).tap(EDGE + 44, EDGE, w - 2 * EDGE - 44, 44, 'open', where)
    let y = HEAD + 24
    if (!tight) {
      const lines = card.name.length * 8.6 > wide ? 2 : 1, word = turn.turn === 'none' ? card.status : turn.word
      sheet.text(left, y, wide, 'book 600', 18, ink('--kbn-ink'), clip(card.name, 110), { lines, lead: 22 })
      y += lines * 22
      sheet.text(left, y, wide - 40, 'sign 400', 13, quiet, `${word} on ${card.originId}`)
      y += 14
    }
    const uid = card.uid ?? card.id
    const wrote = records
      .filter(each => each.fiber === uid && plain(each.text ?? '') && (
        (each.kind in SAID && (Boolean(each.by?.person) || (each.by?.fiber ?? uid) === uid))
        || (each.kind === 'human' && Boolean(each.to?.person))
      ))
      .sort((a, b) => b.timestamp - a.timestamp)
    const said = [
      ...(card.ask && !wrote.some(each => each.kind === 'asked' && each.text === card.ask?.text) ? [{ by: SAID.asked, at: Date.parse(card.ask.at) || 0, words: plain(card.ask.text) }] : []),
      ...wrote.map(each => ({
        by: each.kind === 'human' ? 'you wrote' : each.by?.person ? (each.by.label || each.by.person) : SAID[each.kind],
        at: each.timestamp,
        words: plain(each.text!),
      })),
      ...(card.outcome ? [{ by: 'So far', at: 0, words: plain(card.outcome) }] : []),
    ]
    const letters = tight ? 16 : 15, lead = tight ? 19 : 20, face = tight ? 'book 600' : 'book 400', foot = h - (tight ? 12 : 14)
    // An old picture's age stands at the foot, in place of whole lines.
    let clear = h - 30
    for (const [i, { by, at, words }] of said.entries()) {
      if (!tight) {
        // A line to say who speaks, and two of what it says, or it waits in Rex.
        if (y + 22 + 2 * lead > foot) break
        sheet.rule(left, y, wide, ink('--kbn-rule')).text(left, y + 18, 200, 'book 600 italic', 13, ink('--kbn-owed-deep'), by)
        if (at) sheet.text(w - left, y + 18, 60, 'mono 400', 12, quiet, relativeAge(at, now, { short: true }), { align: 2 })
        y += 22
      }
      const room = Math.floor((foot - y - (tight ? 0 : 14)) / lead) + 1, lines = i === said.length - 1 ? room : Math.min(room, Math.ceil((words.length * letters * 0.5) / wide) + 1)
      sheet.text(left, y + (tight ? 0 : 14), wide, face, letters, soft, clip(words, Math.min(1_400, Math.ceil((lines * wide) / (letters * 0.34)))), { lines, lead })
      for (let base = y + (tight ? 0 : 14) + (lines - 1) * lead; base + 5 > h - 30 && base > y; base -= lead) clear = Math.min(clear, base - 15)
      y += lines * lead + (tight ? 0 : 8)
      if (tight) break
    }
    if (!said.length) sheet.text(left, y + 14, wide, tight ? 'book 600' : 'book 400 italic', 16, soft, tight ? card.name : 'It has written nothing yet.', { lines: 3, lead: 19 })
    return sheet.view(ink('--kbn-parchment'), sheet.rest(frame, where).taps, [w - left, h - 12, 130, quiet, 2], [], new Sheet().rect(-12, clear, w + 24, h - clear + 12, ink('--kbn-parchment')).draw)
  }
}
