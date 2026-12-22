import type { KanbanCard } from '../board/KanbanTypes.js'
import { slug } from '../board/threadOutline.js'
import type { ConversationConsole } from '../board/workspace/conversationConsole.js'
import { headerIcon, type HeaderIcon } from '../board/workspace/headerIcon.js'
import { leadVerb, lifecycleVerbsFor } from '../board/workspace/lifecycleVerbs.js'
import { pageActsFor, pageActSpec, type PageAct, type PageActions } from './pageActions.js'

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
export function rowActs(card: KanbanCard, acts: PageActions, console: ConversationConsole): HTMLElement | null {
  const offered = pageActsFor(card), lead = leadVerb(card, lifecycleVerbsFor(card, true))
  const who = slug(card), opens = console.label(card)
  const order: PageAct[] = [
    ...offered.filter(act => act === 'discard' && act !== lead),
    ...offered.filter(act => act !== 'discard' && act !== lead),
  ]
  const named = (act: PageAct): string => {
    const keys = acts.keys(act)
    return `${pageActSpec(card, act).label} ${who}${keys ? ` (${keys})` : ''}`
  }
  const act = (act: PageAct, extra = ''): HTMLButtonElement => { const { icon, cls } = pageActSpec(card, act); return button(icon, named(act), () => acts.run(card, act), `${cls}${extra}`) }
  const buttons = order.map(each => act(each))
  if (opens) buttons.push(button('console', `${opens} (c)`, () => { void console.open(card) }))
  if (lead) buttons.push(act(lead, ' kbn-row-act-lead'))
  if (!buttons.length) return null
  const strip = document.createElement('span')
  strip.className = 'kbn-row-acts'
  strip.setAttribute('role', 'group')
  strip.setAttribute('aria-label', `${who}'s actions`)
  strip.append(...buttons)
  return strip
}
