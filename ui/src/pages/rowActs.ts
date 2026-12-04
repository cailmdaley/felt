import type { KanbanCard } from '../board/KanbanTypes.js'
import { slug } from '../board/threadOutline.js'
import { headerIcon, type HeaderIcon } from '../board/workspace/headerIcon.js'
import { leadVerb, lifecycleVerbsFor, verbSpec } from '../board/workspace/lifecycleVerbs.js'
import { pageActLabel, pageActsFor, type PageAct, type PageActions } from './pageActions.js'

const ICON: Record<'ask-clear' | 'new_session', HeaderIcon> = { 'ask-clear': 'leave', new_session: 'newSession' }

export interface RowConsole {
  /** What the Console does for this card, in words; undefined when it has nowhere to go. */
  label(card: KanbanCard): string | undefined
  open(card: KanbanCard): void
}

function button(icon: HeaderIcon, label: string, run: () => void, pigment = ''): HTMLButtonElement {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = `kbn-row-act${pigment ? ` ${pigment}` : ''}`
  el.innerHTML = headerIcon(icon)
  el.title = label
  el.setAttribute('aria-label', label)
  el.addEventListener('click', run)
  return el
}

/**
 * A Desk row's acts as small icon buttons, every one the card offers in its
 * menu and its Console: Discard farthest from the pointer's rest at the
 * row's right edge, the others in the menu's order, the Console, and nearest
 * the edge the verb that fits its state (`leadVerb`), the one its page's
 * header wears. Null when it offers none.
 */
export function rowActs(card: KanbanCard, acts: PageActions, console: RowConsole): HTMLElement | null {
  const offered = pageActsFor(card), lead = leadVerb(card, lifecycleVerbsFor(card, true))
  const who = slug(card), opens = console.label(card)
  const order: PageAct[] = [
    ...offered.filter(act => act === 'discard' && act !== lead),
    ...offered.filter(act => act !== 'discard' && act !== lead),
  ]
  const named = (act: PageAct): string => {
    const keys = acts.keys(act)
    return `${pageActLabel(card, act)} ${who}${keys ? ` (${keys})` : ''}`
  }
  const buttons = order.map(act => act === 'ask-clear' || act === 'new_session'
    ? button(ICON[act], named(act), () => acts.run(card, act))
    : button(verbSpec(act, card).icon, named(act), () => acts.run(card, act), verbSpec(act, card).cls))
  if (opens) buttons.push(button('console', `${opens} (c)`, () => console.open(card)))
  if (lead) buttons.push(button(verbSpec(lead, card).icon, named(lead), () => acts.run(card, lead), `${verbSpec(lead, card).cls} kbn-row-act-lead`))
  if (!buttons.length) return null
  const strip = document.createElement('span')
  strip.className = 'kbn-row-acts'
  strip.setAttribute('role', 'group')
  strip.setAttribute('aria-label', `${who}'s actions`)
  strip.append(...buttons)
  return strip
}
