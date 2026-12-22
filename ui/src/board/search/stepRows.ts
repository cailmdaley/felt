/** ArrowDown and ArrowUp move the focus from a search field through the list it answers with, and up past the first row back to the field. False for any other key. */
export function stepRows(event: KeyboardEvent, field: HTMLElement, list: HTMLElement): boolean {
  if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return false
  const stops = [...list.querySelectorAll<HTMLElement>('button')]
  const at = stops.indexOf(event.target as HTMLElement)
  if (event.key === 'ArrowDown') stops[Math.min(stops.length - 1, at + 1)]?.focus({ preventScroll: false })
  else if (at <= 0) field.focus()
  else stops[at - 1]?.focus()
  return true
}
