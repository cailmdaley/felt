/**
 * Opens a file in a 3/4-screen floating window (RexWeb Popup on Mac, normal
 * window/tab in browsers), which learns nothing of the page that opened it.
 */
export function openFloating(url: string): void {
  const availW = typeof window.screen?.availWidth === 'number' && window.screen.availWidth > 0 ? window.screen.availWidth : 1440
  const availH = typeof window.screen?.availHeight === 'number' && window.screen.availHeight > 0 ? window.screen.availHeight : 900
  const w = Math.max(640, Math.round(availW * 0.75))
  const h = Math.max(480, Math.round(availH * 0.75))
  window.open(url, '_blank', `width=${w},height=${h},noopener,noreferrer`)
}
