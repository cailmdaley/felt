// What the daemon puts at the head of a page that is asked for as a drawing
// (`GET /api/v1/file-assets/…?drawn=1`): once the page stands, it draws itself
// and hands the drawing to the page that framed it.
import { drawPage } from './page.js'

addEventListener('load', () => {
  // A chart that a script draws may come a moment after the page.
  setTimeout(() => {
    drawPage(innerWidth, innerHeight).then(
      drawing => parent.postMessage({ drawn: drawing }, '*'),
      (error: unknown) => parent.postMessage({ failed: String(error) }, '*'),
    )
  }, 400)
})
