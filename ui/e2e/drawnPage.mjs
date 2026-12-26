import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { launchBrowser } from './browser.mjs'

// A page's drawing (src/drawn/) beside the page itself: what a phone's widget
// paints of a tapestry looks as the tapestry does here, by day and by night.
// The page below holds one of each kind of thing that tapestries are made of,
// and the drawing is painted by the few lines at the end, which know only the
// operations' own meanings (src/widgets/scene.ts).

const W = 390, H = 600
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Sheet</title><style>
  :root { --paper: #f6f1e4; --ink: #2b241b; --soft: #7a6c58; --card: #fffdf6; color-scheme: light dark }
  @media (prefers-color-scheme: dark) { :root { --paper: #14181d; --ink: #ece4d2; --soft: #a99c86; --card: #1f252c } }
  * { box-sizing: border-box } body { margin: 0; padding: 14px 18px; background: var(--paper); color: var(--ink); font: 15px/1.4 serif }
  section { height: 56px; overflow: hidden } h1 { font-size: 24px; line-height: 1.1; margin: 0 }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 12px } .row { display: contents }
  code { font: 13px monospace; background: #e2b04a66; border-radius: 4px; padding: 1px 4px }
  .card { height: 50px; background: var(--card); border: 1px solid #b9a98a; border-left: 7px solid #a5401e; border-radius: 10px; padding: 6px 10px }
  ul, ol { margin: 0; padding-left: 26px } .caps { font-variant-caps: small-caps; letter-spacing: 1px; font-size: 20px } .up { text-transform: uppercase; font: 12px/1.6 sans-serif; color: var(--soft) }
  a { color: #2a6f8f } input[type=range] { accent-color: #c8443a; width: 150px; vertical-align: middle } .band { background: linear-gradient(90deg, #204050, #c06030); color: #fff; padding: 6px 10px; height: 50px }
</style></head><body>
<section data-part="a heading"><h1>Shear holds to a tenth of a percent</h1></section>
<section data-part="words of several kinds">Bold <b>as brass</b>, <i>slanted</i>, and <a href="#">a link to follow</a>, then S<sub>8</sub> on the next line as it wraps.</section>
<section data-part="a grid whose rows make no box"><div class="grid"><div class="row"><span>Euclid tiles</span><b>1,204</b></div><div class="row"><span>UNIONS tiles</span><b>995</b></div></div></section>
<section data-part="code broken over two lines">Run it with <code>shuttle deploy --hosts local --ref main</code> and see.</section>
<section data-part="a card with one strong edge"><div class="card">Three calls are left before the joint fit.</div></section>
<section data-part="lists"><div class="grid"><ul><li>raw catalog</li><li>cut catalog</li></ul><ol><li>first look</li><li>second look</li></ol></div></section>
<section data-part="a chart"><svg width="354" height="54" viewBox="0 0 354 54"><rect x="4" y="20" width="30" height="30" fill="#3f7d64"/><rect x="40" y="8" width="30" height="42" fill="#c8443a"/><path d="M90 44 Q150 -10 210 30 T330 12" fill="none" stroke="#2a6f8f" stroke-width="3"/><circle cx="210" cy="30" r="5" fill="#d99a1c"/><g transform="translate(225 46)"><text font-size="13" font-family="sans-serif" fill="currentColor">multipole</text></g><rect x="300" y="-40" width="40" height="60" fill="#8a5a9a"/></svg></section>
<section data-part="a picture"><canvas width="708" height="104" style="width:354px;height:52px"></canvas></section>
<section data-part="small capitals and capitals"><span class="caps">Almanac for Advent</span> <span class="up">number three-hundred</span></section>
<section data-part="a control and a band"><div class="grid"><span><input type="range" min="0" max="10" value="10"></span><div class="band">by land and by sea</div></div></section>
<section data-part="what the fold cuts">The page goes on.</section>
<script>
  const c = document.querySelector('canvas').getContext('2d')
  for (let x = 0; x < 708; x += 4) { c.fillStyle = 'hsl(' + (190 + x / 6) + ' 45% ' + (35 + 20 * Math.sin(x / 60)) + '%)'; c.fillRect(x, 0, 4, 104) }
</script></body></html>`

const [frames, runtime] = await Promise.all(['public/sdk/drawn.html', 'dist/sdk/drawn-runtime.js'].map(file => readFile(resolve(file), 'utf8')))
const browser = await launchBrowser()
try {
  // With no color scheme of the test's own, each frame's says what the page in it is told.
  const context = await browser.newContext({ viewport: { width: W, height: H }, colorScheme: null })
  await context.route('http://hub.test/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname === '/sdk/drawn.html') return route.fulfill({ contentType: 'text/html', body: frames })
    if (url.pathname === '/blank') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Blank</title>' })
    // As the daemon serves a framed page: the script that draws it first in its head.
    return route.fulfill({ contentType: 'text/html', body: url.searchParams.has('drawn') ? PAGE.replace('<head>', () => `<head><script>${runtime}</script>`) : PAGE })
  })
  const desk = await context.newPage()
  await desk.goto(`http://hub.test/sdk/drawn.html?page=${encodeURIComponent('/page?drawn=1')}&w=${W}&h=${H}`)
  const drawn = JSON.parse(Buffer.from(await desk.locator('#drawn').textContent(), 'base64').toString())
  await desk.goto('http://hub.test/blank')

  for (const look of ['light', 'dark']) {
    const drawing = drawn[look]
    assert.equal(drawing.failed, undefined)
    assert.deepEqual([drawing.w, drawing.h, drawing.heading, drawing.top, drawing.head[0]], [W, H, 'Shear holds to a tenth of a percent', 14, 14])
    const page = await context.newPage()
    await page.emulateMedia({ colorScheme: look })
    await page.goto('http://hub.test/page')
    const parts = await page.evaluate(() => [...document.querySelectorAll('[data-part]')].map(el => { const { x, y, width, height } = el.getBoundingClientRect(); return { part: el.dataset.part, x, y, w: width, h: height } }))
    const picture = (await page.screenshot()).toString('base64')
    await page.close()
    // Both pictures in squares of 6 pixels, whose means a letter's exact edge does not move.
    const { off, painted } = await desk.evaluate(async ({ drawing, picture, parts, painter, W, H }) => {
      const canvas = () => new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true })
      const shot = canvas(), made = canvas()
      shot.drawImage(await createImageBitmap(await (await fetch('data:image/png;base64,' + picture)).blob()), 0, 0)
      made.fillStyle = drawing.ground
      made.fillRect(0, 0, W, H)
      new Function('c', 'ops', painter)(made, drawing.ops)
      const mean = (c, x, y) => { const { data } = c.getImageData(x, y, 6, 6), sum = [0, 0, 0]; for (let i = 0; i < data.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += data[i + k] / 36; return sum }
      const off = parts.map(({ part, x, y, w, h }) => {
        let apart = 0, squares = 0
        for (let j = Math.ceil(y); j + 6 <= Math.min(H, y + h); j += 6) for (let i = Math.ceil(x); i + 6 <= x + w; i += 6) {
          const a = mean(shot, i, j), b = mean(made, i, j)
          squares++
          if (Math.max(...a.map((v, k) => Math.abs(v - b[k]))) > 40) apart++
        }
        return { part, apart: apart / squares }
      })
      return { off, painted: btoa(String.fromCharCode(...new Uint8Array(await (await made.canvas.convertToBlob()).arrayBuffer()))) }
    }, { drawing, picture, parts, painter: PAINTER(), W, H })
    // The two pictures, to look at: DRAWN_OUT=<folder>.
    if (process.env.DRAWN_OUT) for (const [name, png] of [['page', picture], ['drawing', painted]]) await writeFile(resolve(process.env.DRAWN_OUT, `${look}-${name}.png`), Buffer.from(png, 'base64'))
    for (const { part, apart } of off) assert.ok(apart < 0.015, `${look}: ${part} looks as it does on the page (${(apart * 100).toFixed(1)}% of it differs)`)
    console.log(`ok ${look}: ${off.length} parts of the page, the most different ${(Math.max(...off.map(each => each.apart)) * 100).toFixed(1)}%`)
  }
} finally { await browser.close() }

/** The operations a drawing is made of, painted on a canvas. */
function PAINTER() {
  return `
    const CELLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', FACES = { book: 'serif', mono: 'monospace', sans: 'sans-serif' }
    const font = (face, size, caps) => { const [voice, weight, slope = ''] = face.split(' '); return slope + ' ' + (caps ? 'small-caps ' : '') + weight + ' ' + size + 'px ' + FACES[voice] }
    const say = (x, y, w, face, size, color, words, turn, caps) => { c.save(); c.translate(x, y); if (turn) c.rotate(turn * Math.PI / 180); c.font = font(face, size, caps); c.fillStyle = color; c.scale(w ? w / c.measureText(words).width : 1, 1); c.fillText(words, 0, 0); c.restore() }
    const does = {
      fill(d, color) { c.fillStyle = color; c.fill(new Path2D(d)) },
      line(d, color, width, dash) { c.strokeStyle = color; c.lineWidth = width; c.lineCap = dash ? 'butt' : 'round'; c.setLineDash(dash ?? []); c.stroke(new Path2D(d)) },
      dots(at, r, color, width) { for (let i = 0; i < at.length; i += 2) { c.beginPath(); c.arc(at[i], at[i + 1], r, 0, 7); c.setLineDash([]); c.fillStyle = c.strokeStyle = color; c.lineWidth = width; width ? c.stroke() : c.fill() } },
      fade(x, y, w, h, from, to, across) { const g = c.createLinearGradient(x, y, across ? x + w : x, across ? y : y + h); g.addColorStop(0, from); g.addColorStop(1, to); c.fillStyle = g; c.fillRect(x, y, w, h) },
      set(x, y, w, face, size, color, words, turn) { say(x, y, w, face, size, color, words, turn) },
      caps(x, y, w, face, size, color, words, align = 0) { say(x - w * align / 2, y, w, face, size, color, words, 0, true) },
      text(x, y, w, lines, face, size, lead, color, words, align = 0) { c.font = font(face, size); say(x - c.measureText(words).width * align / 2, y, 0, face, size, color, words) },
      cells(x, y, w, h, columns, palette, cells) {
        const each = [...cells.matchAll(/(.)(?:!([0-9a-z]+);)?/g)].flatMap(([, cell, run]) => Array(run ? parseInt(run, 36) : 1).fill(CELLS.indexOf(cell))), rows = each.length / columns
        each.forEach((color, i) => { c.fillStyle = '#' + palette.slice(color * 6, color * 6 + 6); c.fillRect(x + (i % columns) * w / columns, y + Math.floor(i / columns) * h / rows, w / columns + 0.2, h / rows + 0.2) })
      },
      within(x, y, w, h, ops) { c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip(); all(ops); c.restore() },
    }
    const all = ops => { for (const [what, ...how] of ops) does[what](...how) }
    all(ops)`
}
