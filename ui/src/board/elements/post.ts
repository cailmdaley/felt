import { fiberOf, kindWord, officeOf, type Item } from '../channels.js'
import { slug } from '../threadOutline.js'
import { renderMarkdown } from '../utils.js'
import { timeEl } from './time.js'
import './post.css'

export interface PostParts {
  now: number
  /** Its thread's state dot, which opens the thread's view. */
  dot: HTMLElement
  /** Opens the thread's view, as choosing the post does. */
  open(): void
  /** It follows a line of the same thread within `GROUP_MS`: it drops its head, its age shown on hover. */
  grouped?: boolean
  /** What settles it while it waits (its ✓, or Temper and Discard), at the head's end. */
  actions?: HTMLElement[]
  /** Its files, below its words. */
  previews?: HTMLElement
}

const el = (tag: string, className: string, text?: string): HTMLElement => {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/**
 * One line a thread addressed to the human: its state dot; a head with the
 * thread's slug (in its line's colour), its office when that is not its slug,
 * the other person it came from or went to,
 * what it asks of the human when it asks anything, and its age; its words as
 * Markdown; and the files it carries. A line grouped under the one before it
 * drops its head, its age shown on hover. A line that waits carries what
 * settles it at its head's end, which leaves it in the stream. Choosing the
 * post, outside its buttons and previews, opens the thread's view.
 */
export function post(item: Item, { now, dot, open, grouped = false, actions = [], previews }: PostParts): HTMLLIElement {
  const { card } = item, kind = kindWord(item), name = slug(card), office = officeOf(card.shuttleRole)
  const row = document.createElement('li')
  row.className = 'kbn-ch-item'
  row.dataset.kind = item.kind
  row.dataset.slug = name
  if (item.line) row.dataset.line = item.line
  row.dataset.fiber = fiberOf(card)
  // Waiting and unread it is gold; waiting and read, only its edge is.
  row.toggleAttribute('data-waiting', item.waiting && !item.read)
  row.toggleAttribute('data-open', item.waiting && item.read)
  row.toggleAttribute('data-grouped', grouped)
  const who = el('button', 'kbn-ch-who', name) as HTMLButtonElement
  who.type = 'button'
  who.addEventListener('click', open)
  who.dataset.item = `item:${item.id}`
  who.title = `Open ${card.name}`
  const age = timeEl(item.at, now, 'kbn-ch-age')
  const head = el('div', 'kbn-ch-item-head')
  who.setAttribute('aria-label', [name, item.party, kind].filter(Boolean).join(' '))
  head.append(who, ...office && office !== name ? [el('span', 'kbn-ch-role', office)] : [], ...item.party ? [el('span', 'kbn-ch-role', item.party)] : [], ...kind ? [el('span', 'kbn-ch-kind', kind)] : [], age)
  if (actions.length) {
    const acts = el('span', 'kbn-ch-actions')
    acts.append(...actions)
    head.append(acts)
  }
  const body = el('div', 'kbn-ch-item-body')
  body.append(head)
  if (item.text) {
    const text = el('div', 'kbn-ch-item-text')
    text.innerHTML = renderMarkdown(item.text)
    body.append(text)
  }
  if (previews) body.append(previews)
  row.append(dot, body)
  // The whole post opens the view, save its buttons, its previews and a selection.
  row.addEventListener('click', event => {
    if ((event.target as Element).closest('button, a, .uf') || getSelection()?.toString()) return
    open()
  })
  return row
}
