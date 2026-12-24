// Draws a SelectionView into the Fleet Map's sheet or panel. Every row and
// action is a real control: a thread is an <a href> to its page (so a
// modified click or a long press works natively), a place or a plain fiber a
// button. The page decides what a plain click does.

import type { Action, CitersRequest, Row, SelectionView, Target } from './selection.js'

export interface SelectionHandlers {
  /** A row was chosen with a plain click; `e` is that click. */
  row(row: Row, e: MouseEvent): void
  /** A place in the context line, or a row's ⌖, was chosen. */
  select(target: Target): void
  /** An action was chosen with a plain click. */
  action(action: Action, e: MouseEvent): void
  /** A citation count was chosen to open the citers list. */
  citers?(req: CitersRequest): void
  /** Another side of the surface was chosen. */
  tab?(id: string): void
}

/** A click the browser should keep: a new tab, a new window, a download. */
export function modified(e: MouseEvent): boolean {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/**
 * Shows `next` in `host`, keeping what is there already where it stands for
 * the same thing. The sheet is drawn again whenever the fleet or a note's name
 * comes in, and a button must not go from under a finger that is on it.
 */
export function show(host: Element, next: HTMLElement): void {
  if (host.childNodes.length === 1 && alike(host.firstChild!, next)) become(host.firstChild!, next)
  else host.replaceChildren(next)
}

const alike = (a: Node, b: Node): boolean =>
  a.nodeName === b.nodeName && (!(a instanceof HTMLElement) || a.dataset.key === (b as HTMLElement).dataset.key)

function become(node: Node, next: Node): void {
  if (!(node instanceof HTMLElement) || !(next instanceof HTMLElement)) {
    if (node.nodeValue !== next.nodeValue) node.nodeValue = next.nodeValue
    return
  }
  for (const { name } of [...node.attributes]) if (!next.hasAttribute(name)) node.removeAttribute(name)
  for (const { name, value } of [...next.attributes]) if (node.getAttribute(name) !== value) node.setAttribute(name, value)
  node.onclick = next.onclick
  const old = [...node.childNodes]
  const wanted = [...next.childNodes]
  wanted.forEach((child, i) => {
    if (!old[i]) node.append(child)
    else if (alike(old[i], child)) become(old[i], child)
    else old[i].replaceWith(child)
  })
  for (const extra of old.slice(wanted.length)) extra.remove()
}

/** The title, the line that places it, and the actions. */
export function renderHeader(host: HTMLElement, view: SelectionView, h: SelectionHandlers): void {
  const head = el('div', 'rd-header')
  head.dataset.key = view.slug ?? ''
  if (view.tabs) {
    const tabs = el('div', 'rd-tabs')
    tabs.setAttribute('role', 'tablist')
    for (const tab of view.tabs) {
      const b = el('button', 'rd-tab' + (tab.active ? ' active' : ''), tab.label)
      b.type = 'button'
      b.setAttribute('role', 'tab')
      b.setAttribute('aria-selected', String(tab.active))
      b.onclick = () => h.tab?.(tab.id)
      tabs.append(b)
    }
    head.append(tabs)
  }
  const titleRow = el('div', 'rd-title-row')
  titleRow.append(el('span', `rd-badge ${view.tone}`, view.badge), el('h2', 'rd-title', view.title))
  head.append(titleRow)

  const context = el('div', 'rd-context')
  view.context.forEach((crumb, i) => {
    if (i > 0) context.append(el('span', 'rd-sep', crumb.target && view.context[i - 1].target ? '›' : '·'))
    if (crumb.citers) {
      const req = crumb.citers
      const b = el('button', 'rd-citers-btn', crumb.text)
      b.type = 'button'
      b.dataset.citersId = req.id
      b.title = `Show fibers citing ${req.title}`
      b.onclick = () => h.citers?.(req)
      context.append(b)
    } else if (crumb.target) {
      const target = crumb.target
      const b = el('button', 'rd-place', crumb.text)
      b.type = 'button'
      b.onclick = () => h.select(target)
      context.append(b)
    } else {
      context.append(el('span', 'rd-fact', crumb.text))
    }
  })
  head.append(context)

  if (view.actions.length) {
    const actions = el('div', 'rd-actions')
    for (const action of view.actions) {
      const cls = `rd-btn ${action.kind}${action.primary ? ' primary' : ''}${action.armed ? ' armed' : ''}`
      const node = action.href ? el('a', cls, action.label) : el('button', cls, action.label)
      node.dataset.key = action.kind
      if (node instanceof HTMLAnchorElement) node.href = action.href!
      else {
        node.type = 'button'
        node.disabled = Boolean(action.busy)
      }
      node.onclick = (e: MouseEvent) => {
        if (node instanceof HTMLAnchorElement && modified(e)) return
        e.preventDefault()
        h.action(action, e)
      }
      actions.append(node)
    }
    head.append(actions)
  }
  show(host, head)
}

/**
 * The summary, the lists and the slug. `locate` gives each thread row a ⌖
 * that shows it on the map, for a width whose row tap leaves the map.
 */
export function renderSections(view: SelectionView, h: SelectionHandlers, locate: boolean): HTMLElement {
  const pad = el('div', 'rd-pad')
  pad.dataset.key = view.slug ?? ''
  if (view.summary) pad.append(el('p', 'rd-summary', view.summary))
  for (const section of view.sections) {
    const block = el('section', 'rd-section')
    block.append(el('h3', 'rd-section-title', section.title))
    if (section.note) block.append(el('p', 'rd-section-note', section.note))
    if (section.rows.length) {
      const list = el('ul', 'rd-rows')
      for (const row of section.rows) list.append(rowItem(row, h, locate))
      block.append(list)
    }
    if (section.more) block.append(el('p', 'rd-more', section.more))
    pad.append(block)
  }
  if (view.slug) pad.append(el('div', 'rd-slug', view.slug))
  return pad
}

function rowItem(row: Row, h: SelectionHandlers, locate: boolean): HTMLLIElement {
  const li = el('li', 'rd-row-item')
  li.dataset.key = row.key
  const link = row.href ? el('a', 'rd-row') : el('button', 'rd-row')
  if (link instanceof HTMLAnchorElement) link.href = row.href!
  else link.type = 'button'
  link.dataset.target = row.target.kind
  if (row.mark) link.append(el('span', `map-way-mark ${row.mark.tone}`, row.mark.text))
  else if (row.state) link.append(el('span', `rd-row-dot ${row.state}`))
  const text = el('span', `rd-row-text${row.whole ? ' whole' : ''}`)
  text.append(el('span', 'rd-row-name', row.name))
  if (row.quote) text.append(el('span', 'rd-row-quote', row.quote))
  if (row.meta) text.append(el('span', 'rd-row-meta', row.meta))
  if (row.bar) {
    const bar = el('span', 'rd-row-bar')
    bar.setAttribute('aria-hidden', 'true')
    bar.style.width = `${Math.max(2, row.bar.size * 100).toFixed(1)}%`
    const part = el('span', '')
    part.style.width = `${(row.bar.part * 100).toFixed(1)}%`
    bar.append(part)
    text.append(bar)
  }
  link.append(text)
  if (row.target.kind !== 'thread' || !locate) link.append(el('span', 'rd-row-go', '›'))
  link.title = row.name
  link.onclick = (e: MouseEvent) => {
    if (link instanceof HTMLAnchorElement && modified(e)) return
    e.preventDefault()
    h.row(row, e)
  }
  li.append(link)
  if (locate && row.target.kind === 'thread') {
    const target = row.target
    const find = el('button', 'rd-row-locate', '⌖')
    find.type = 'button'
    find.title = `Show ${row.name} on the map`
    find.setAttribute('aria-label', `Show ${row.name} on the map`)
    find.onclick = () => h.select(target)
    li.append(find)
  }
  return li
}
