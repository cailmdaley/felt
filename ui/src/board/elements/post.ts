import { fiberOf, kindWord, officeOf, type Item } from '../channels.js'
import type { BoardOption, SkepticVerdict, StoredDecision } from '../decisions.js'
import { skepticStrip } from '../skepticStrip.js'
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
  /** Existing recorded decision for this item's options, if any. */
  chosen?: StoredDecision
  /** Called when the human picks an inline option or challenges the premise. */
  onChoose?: (option: BoardOption | 'challenge') => Promise<void> | void
  /** Jump to the correcting post that supersedes this one. */
  onJumpCorrection?: (recordId: string) => void
  /** Cross-family skeptic verdict for this fiber, if present. */
  skeptic?: SkepticVerdict
  /** Triggers an on-demand cross-family skeptic review. */
  onRunSkeptic?: (force?: boolean) => Promise<void>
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
export function post(item: Item, { now, dot, open, grouped = false, actions = [], previews, chosen, onChoose, onJumpCorrection, skeptic, onRunSkeptic }: PostParts): HTMLLIElement {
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
  if (item.supersededBy) row.setAttribute('data-superseded', item.supersededBy)
  if (item.corrects) row.setAttribute('data-correction', item.corrects)
  const who = el('button', 'kbn-ch-who', name) as HTMLButtonElement
  who.type = 'button'
  who.addEventListener('click', open)
  who.dataset.item = `item:${item.id}`
  who.title = `Open ${card.name}`
  const age = timeEl(item.at, now, 'kbn-ch-age')
  const head = el('div', 'kbn-ch-item-head')
  who.setAttribute('aria-label', [name, item.party, kind].filter(Boolean).join(' '))
  head.append(
    who,
    ...office && office !== name ? [el('span', 'kbn-ch-role', office)] : [],
    ...item.party ? [el('span', 'kbn-ch-role', item.party)] : [],
    ...item.corrects ? [el('span', 'kbn-ch-correction-badge', 'correction')] : [],
    ...kind ? [el('span', 'kbn-ch-kind', kind)] : [],
    age,
  )
  if (actions.length) {
    const acts = el('span', 'kbn-ch-actions')
    acts.append(...actions)
    head.append(acts)
  }
  const body = el('div', 'kbn-ch-item-body')
  body.append(head)
  if (item.supersededBy) {
    const sup = document.createElement('button')
    sup.type = 'button'
    sup.className = 'kbn-ch-superseded'
    sup.textContent = 'Superseded by a later correction ↗'
    sup.addEventListener('click', event => {
      event.stopPropagation()
      onJumpCorrection?.(item.supersededBy!)
    })
    body.append(sup)
  }
  if (item.text) {
    const text = el('div', 'kbn-ch-item-text')
    text.innerHTML = renderMarkdown(item.text)
    body.append(text)
  }
  if (item.options?.length) {
    const choices = el('div', 'kbn-ch-options')
    choices.setAttribute('role', 'group')
    choices.setAttribute('aria-label', `Choices for ${name}`)
    for (const option of item.options) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'kbn-ch-opt'
      const picked = chosen?.choice === option.id
      btn.toggleAttribute('data-selected', picked)
      btn.toggleAttribute('data-default', !!option.default)
      if (option.mode) btn.dataset.mode = option.mode
      btn.setAttribute('aria-pressed', String(picked))
      btn.textContent = option.default && !picked ? `${option.label} · running` : picked ? `${option.label} ✓` : option.label
      btn.title = option.mode === 'hold' ? 'Waiting for your call' : option.default ? 'Default already running — tap to keep or pick another to bend' : 'Tap to choose'
      btn.addEventListener('click', event => {
        event.stopPropagation()
        if (!onChoose) return
        btn.disabled = true
        void Promise.resolve(onChoose(option)).finally(() => { btn.disabled = false })
      })
      choices.append(btn)
    }
    if (onChoose) {
      const challenge = document.createElement('button')
      challenge.type = 'button'
      challenge.className = 'kbn-ch-opt kbn-ch-opt-challenge'
      challenge.textContent = '⚑ Challenge premise'
      challenge.title = 'Push back on the framing instead of picking an option'
      challenge.addEventListener('click', event => {
        event.stopPropagation()
        void onChoose('challenge')
      })
      choices.append(challenge)
    }
    body.append(choices)
  }
  if (skeptic || (item.kind === 'close' && item.waiting && onRunSkeptic)) {
    body.append(skepticStrip({ verdict: skeptic, onRun: onRunSkeptic, expandCautions: item.waiting }))
  }
  if (previews) body.append(previews)
  row.append(dot, body)
  // The whole post opens the view, save its buttons, its previews, skeptic details and a selection.
  row.addEventListener('click', event => {
    if ((event.target as Element).closest('button, a, .uf, .kbn-skeptic, .kbn-ch-options') || getSelection()?.toString()) return
    open()
  })
  return row
}
