import '@ui-sdk/web/tabs'

/** A page's row of tabs, on the board's tablist: the arrows, Home and End move the choice, a press goes through the tab's own click. */
export class TabStrip<Id extends string> {
  readonly el = document.createElement('ui-tabs')
  private readonly tabs: Array<{ id: Id; tab: HTMLButtonElement; part: HTMLElement }>

  constructor(label: string, names: Record<Id, string>, choose: (id: Id) => void) {
    this.el.className = 'pg-tabs'
    this.el.addEventListener('valuechange', event => {
      if (event.detail.reason === 'list-navigation') choose(event.detail.value as Id)
    })
    const list = document.createElement('ui-tabs-list')
    list.className = 'pg-mode-tabs'
    list.setAttribute('aria-label', label)
    this.tabs = (Object.keys(names) as Id[]).map(id => {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = 'pg-mode-pill'
      tab.dataset.mode = id
      tab.textContent = names[id]
      tab.addEventListener('click', () => choose(id))
      const part = document.createElement('ui-tabs-tab')
      part.setAttribute('value', id)
      part.append(tab)
      list.append(part)
      return { id, tab, part }
    })
    this.el.append(list)
  }

  /** Marks the chosen tab, and shows only those `present`: the arrows would stop on a hidden one, so it stands outside its part. */
  paint(chosen: Id, present: Partial<Record<Id, boolean>> = {}): void {
    for (const { id, tab, part } of this.tabs) {
      const shown = present[id] ?? true
      if (tab.hidden === shown) {
        tab.hidden = !shown
        if (shown) { tab.replaceWith(part); part.append(tab) } else part.replaceWith(tab)
      }
      tab.toggleAttribute('data-active', id === chosen)
    }
    this.el.value = chosen
  }
}
