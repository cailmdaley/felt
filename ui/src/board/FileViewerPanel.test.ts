// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { buildFileViewer, disposeFileViewer, suspendFileViewer, htmlWithBase, htmlAssetUrl, pinViewportUnits, pageWeight } from './FileViewerPanel.js'
import { envelope } from './workspace/DocumentBridge.js'
import { fileTabUrl, resetDocumentResources } from './documentResources.js'
import { Thumbnail } from './workspace/Thumbnail.js'
const ready = (frame: HTMLIFrameElement) => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: envelope('ready') }))
const responseWithBlob = (content: string): Response => new Response(content)
const pdfRenderer = vi.hoisted(() => ({ mount: vi.fn() }))
vi.mock('./pdfViewer.js', () => ({ mountPdfViewer: pdfRenderer.mount }))
const changeRenderer = vi.hoisted(() => ({ mount: vi.fn(), release: vi.fn() }))
vi.mock('./workspace/change/ChangeReader.js', () => ({ mountChangeReader: changeRenderer.mount, releaseChangeHighlighter: changeRenderer.release }))
vi.mock('./workspace/change/changeModel.js', () => ({ changeIdentity: (source: string) => source }))
afterEach(() => { for (const viewer of document.querySelectorAll<HTMLElement>('.kbn-fileview-frame-wrap')) disposeFileViewer(viewer); vi.unstubAllGlobals(); resetDocumentResources() })

const watch = vi.hoisted(() => ({ content: null as null | ((value: string) => void), error: null as null | ((error: unknown) => void), recover: null as null | (() => void), stop: vi.fn() }))
vi.mock('./LiveFileRefresh.js', () => ({ watchLiveFile: vi.fn((_url, content, error, options) => {
  watch.content = content
  watch.error = error
  watch.recover = options?.onRecover
  return Object.assign(watch.stop, { suspend: vi.fn(), resume: vi.fn(async () => {}) })
}) }))
beforeEach(() => {
  document.body.replaceChildren()
  watch.stop.mockClear()
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
  pdfRenderer.mount.mockReset().mockImplementation((host: HTMLElement, _bytes: ArrayBuffer, ready: () => void) => {
    const rendered = document.createElement('div')
    rendered.className = 'pdfViewer'
    rendered.textContent = 'Rendered PDF pages'
    host.replaceChildren(rendered)
    ready()
    return { ready: Promise.resolve(), dispose: () => host.replaceChildren() }
  })
})

/** The replacement frame, loading out of sight beside the shown one. */
const staged = (viewer: HTMLElement): HTMLIFrameElement => viewer.querySelector<HTMLIFrameElement>('iframe[style*="opacity"]')!

describe('workspace file viewer hooks', () => {
  it('pins viewport-height units in styles, leaving prose untouched', () => {
    const html = `<style>.a { height: 100vh; min-height: 12.5svh; max-height: .5dvh }</style><p style="height: 25lvh; margin: -1.25vh">100vh</p>`
    expect(pinViewportUnits(html, 800)).toBe(`<style>.a { height: 800px; min-height: 100px; max-height: 4px }</style><p style="height: 200px; margin: -10px">100vh</p>`)
  })
  it('resolves Markdown images against the deliverable directory and byte-owning host', () => {
    const viewer = buildFileViewer('', '/reports/run/notes.md', 'host-b')
    watch.content!('![Plot](figures/wide.png)')
    const image = viewer.querySelector('img')!
    const source = new URL(image.src)
    expect(source.pathname).toBe('/api/v1/file')
    expect(source.searchParams.get('path')).toBe('/reports/run/figures/wide.png')
    expect(source.searchParams.get('origin')).toBe('host-b')
    disposeFileViewer(viewer)
  })
  it('marks a page another person sent, which the board then tells nothing', () => {
    const marked = (path: string): boolean => {
      const viewer = buildFileViewer('', path, 'host-b')
      watch.content!('<p>Report</p>')
      return 'received' in viewer.querySelector('iframe')!.dataset
    }
    expect([marked('/data/received-posts/01KTS/report.html'), marked('/reports/run/report.html')]).toEqual([true, false])
  })
  it('renders a Markdown file\'s prose without its frontmatter', () => {
    const viewer = buildFileViewer('', '/store/.felt/work/task/task.md', 'host-b')
    watch.content!('---\nname: Task\nstatus: closed\ntempered: true\n---\n\n## Desired State\n\nThe cut is chosen.\n')
    expect([...viewer.querySelectorAll('h2, p, hr')].map(each => each.textContent)).toStrictEqual(['Desired State', 'The cut is chosen.'])
    // A rule later in the prose stays a rule.
    watch.content!('Above.\n\n---\n\nBelow.\n')
    expect(viewer.querySelectorAll('hr')).toHaveLength(1)
    // A file that opens on a rule keeps the prose between it and the next.
    watch.content!('---\n\nKept.\n\n---\n\nAfter.\n')
    expect([...viewer.querySelectorAll('p')].map(each => each.textContent)).toStrictEqual(['Kept.', 'After.'])
    expect(viewer.querySelectorAll('hr')).toHaveLength(2)
    disposeFileViewer(viewer)
  })
  it('reloads a rewritten change through the live watcher with a new review identity', async () => {
    const dispose = vi.fn()
    changeRenderer.mount.mockImplementation((root: HTMLElement, bundle: { title: string }) => {
      const scroller = document.createElement('div'); scroller.textContent = bundle.title; root.replaceChildren(scroller)
      return { scroller, dispose }
    })
    const onState = vi.fn()
    const viewer = buildFileViewer('', '/review.change.json', 'host-a', undefined, undefined, { onState })
    document.body.append(viewer)
    watch.content!(JSON.stringify({ version: 2, title: 'First', repo: { name: 'r', dir: '/r', forge_url: null }, base: 'a'.repeat(40), head: 'b'.repeat(40), base_ref: 'main', head_ref: 'head', commits: [], files: [], story: null }))
    await vi.waitFor(() => expect(viewer.textContent).toBe('First'))
    const first = changeRenderer.mount.mock.calls.at(-1)!
    const identity = first[2], revision = first[3]
    const reader = viewer.firstElementChild
    watch.error!(new Error('daemon restarting'))
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', hasContent: true }))
    expect(viewer.firstElementChild).toBe(reader)
    expect(dispose).not.toHaveBeenCalled()
    watch.recover!()
    expect(onState).toHaveBeenLastCalledWith({ status: 'ready' })
    expect(viewer.firstElementChild).toBe(reader)
    expect(changeRenderer.mount).toHaveBeenCalledTimes(1)
    watch.content!(JSON.stringify({ version: 2, title: 'Rebaked', repo: { name: 'r', dir: '/r', forge_url: null }, base: 'a'.repeat(40), head: 'b'.repeat(40), base_ref: 'main', head_ref: 'head', commits: [], files: [], story: null }))
    await vi.waitFor(() => expect(viewer.textContent).toBe('Rebaked'))
    expect(changeRenderer.mount.mock.calls.at(-1)![2]).toBe(identity)
    expect(changeRenderer.mount.mock.calls.at(-1)![3]).not.toBe(revision)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(changeRenderer.release).not.toHaveBeenCalled()
    disposeFileViewer(viewer)
    expect(changeRenderer.release).toHaveBeenCalledOnce()
    expect(watch.stop).toHaveBeenCalled()
  })
  it('bakes a constitution change on its owner, then reads the baked bundle with links beside the fiber', async () => {
    changeRenderer.mount.mockImplementation((root: HTMLElement, bundle: { title: string }) => {
      const scroller = document.createElement('div'); scroller.textContent = bundle.title; root.replaceChildren(scroller)
      return { scroller, dispose: vi.fn() }
    })
    watch.content = null
    let answer!: (response: Response) => void
    const fetch = vi.fn(() => new Promise<Response>(resolve => { answer = resolve }))
    vi.stubGlobal('fetch', fetch)
    const onState = vi.fn()
    const viewer = buildFileViewer('', '/store/.felt/work/task/task.md', 'host-b', undefined, undefined, { kind: 'change', bake: { uid: 'UID1', prs: [] }, onState })
    document.body.append(viewer)
    expect(viewer.textContent).toBe('Baking…')
    expect(onState).toHaveBeenLastCalledWith({ status: 'ready' })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/fibers/UID1/change')
    expect(JSON.parse(init.body as string)).toEqual({ origin: 'host-b' })
    answer(new Response(JSON.stringify({ path: '/cache/felt/changes/UID1/topic.change.json', report: {} })))
    await vi.waitFor(() => expect(watch.content).not.toBeNull())
    watch.content!(JSON.stringify({ version: 2, title: 'Topic', repo: { name: 'r', dir: '/r', forge_url: null }, base: 'a'.repeat(40), head: 'b'.repeat(40), base_ref: 'main', head_ref: 'topic', commits: [], files: [], story: null }))
    await vi.waitFor(() => expect(viewer.textContent).toBe('Topic'))
    const [, , identity, , , , , markdown] = changeRenderer.mount.mock.calls.at(-1)!
    expect(identity).toBe('host-b:/cache/felt/changes/UID1/topic.change.json')
    expect(markdown).toEqual({ basePath: '/store/.felt/work/task', originId: 'host-b' })
    disposeFileViewer(viewer)
    expect(watch.stop).toHaveBeenCalled()
  })
  it('says why a bake failed in one line in the page', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: '/work is not a Git repository' }), { status: 422 })))
    const onState = vi.fn()
    const viewer = buildFileViewer('', '/store/.felt/work/task/task.md', 'host-a', undefined, undefined, { kind: 'change', bake: { uid: 'UID1', prs: [] }, onState })
    await vi.waitFor(() => expect(viewer.querySelector('[role="alert"]')?.textContent).toBe('Could not bake this change: /work is not a Git repository'))
    expect(onState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }))
    disposeFileViewer(viewer)
  })
  it('bakes a constitution that follows one PR directly, leaving the PR to its owner', () => {
    const fetch = vi.fn(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetch)
    const viewer = buildFileViewer('', '/store/.felt/work/task/task.md', 'host-a', undefined, undefined, { kind: 'change', bake: { uid: 'UID3', prs: [7] } })
    expect(viewer.querySelector('.change-pr-list')).toBeNull()
    expect(fetch).toHaveBeenCalledOnce()
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ origin: 'host-a' })
    disposeFileViewer(viewer)
  })
  it('opens a constitution that follows several PRs on their list, and bakes the one a row opens', async () => {
    changeRenderer.mount.mockImplementation((root: HTMLElement, bundle: { title: string }) => {
      const scroller = document.createElement('div'); scroller.textContent = bundle.title; root.replaceChildren(scroller)
      return { scroller, dispose: vi.fn() }
    })
    watch.content = null
    const listings = [
      { number: 12, title: 'Open one', head_branch: 'feat/a', base_branch: 'develop', state: 'OPEN', draft: false, checks: { total: 2, passed: 2, failed: 0, pending: 0 }, additions: 40, deletions: 3 },
      { number: 404, error: 'gh pr view 404: not found' },
      { number: 5, title: 'Merged one', head_branch: 'feat/b', base_branch: 'develop', state: 'MERGED', draft: false, checks: { total: 0, passed: 0, failed: 0, pending: 0 }, additions: 1, deletions: 9 },
    ]
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? new Response(JSON.stringify({ path: `/cache/pr-${JSON.parse(init.body as string).pr}.change.json`, report: {} }))
      : new Response(JSON.stringify({ prs: listings })))
    vi.stubGlobal('fetch', fetch)
    const open = () => buildFileViewer('', '/store/.felt/work/steward/steward.md', 'host-b', undefined, undefined, { kind: 'change', bake: { uid: 'UID2', prs: [12, 404, 5] } })
    const viewer = open()
    document.body.append(viewer)
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][0]).toBe('/api/v1/changes/UID2?origin=host-b')
    await vi.waitFor(() => expect(viewer.querySelectorAll('.change-pr-row')[0].textContent).toContain('Open one'))
    const rows = [...viewer.querySelectorAll<HTMLButtonElement>('.change-pr-row')]
    expect(rows.map(row => row.dataset.pr)).toEqual(['12', '404', '5'])
    expect(rows[0].textContent).toBe('#12Open onefeat/a → developOpen2 checks pass+40 −3')
    expect(rows[1].textContent).toContain('gh pr view 404: not found')
    expect(rows[2].querySelector('.change-pr-state')!.textContent).toBe('Merged')

    rows[0].click()
    const bake = fetch.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(bake[1]!.body as string)).toEqual({ origin: 'host-b', pr: 12 })
    expect(viewer.querySelector('.change-pr-label')!.textContent).toBe('#12 Open one')
    expect(viewer.querySelector<HTMLButtonElement>('[aria-label="Previous PR"]')!.disabled).toBe(true)
    await vi.waitFor(() => expect(watch.content).not.toBeNull())
    watch.content!(JSON.stringify({ version: 2, title: 'Open one', repo: { name: 'r', dir: '/r', forge_url: null }, base: 'a'.repeat(40), head: 'b'.repeat(40), base_ref: 'develop', head_ref: 'feat/a', commits: [], files: [], story: null }))
    await vi.waitFor(() => expect(viewer.querySelector('.change-pr-slot')!.textContent).toBe('Open one'))

    viewer.querySelector<HTMLButtonElement>('[aria-label="Next PR: #404"]')!.click()
    expect(viewer.querySelector('.change-pr-label')!.textContent).toBe('#404')
    expect(JSON.parse(fetch.mock.calls.at(-1)![1]!.body as string)).toEqual({ origin: 'host-b', pr: 404 })

    disposeFileViewer(viewer)
    // A rebuild, on Refresh or a return to the page, re-bakes the PR open.
    const again = open()
    expect(again.querySelector('.change-pr-label')!.textContent).toBe('#404')
    expect(JSON.parse(fetch.mock.calls.at(-1)![1]!.body as string)).toEqual({ origin: 'host-b', pr: 404 })
    again.querySelector<HTMLButtonElement>('.change-pr-back')!.click()
    expect(again.querySelectorAll('.change-pr-row')).toHaveLength(3)
    disposeFileViewer(again)
    expect(open().querySelector('.change-pr-list'), 'back on the list, the next open starts there').not.toBeNull()
  })
  describe('a Change page that lists several PRs', () => {
    const listed = [
      { number: 1, title: 'First', head_branch: 'a', base_branch: 'main', state: 'OPEN', draft: false, checks: { total: 0, passed: 0, failed: 0, pending: 0 }, additions: 1, deletions: 0 },
      { number: 2, title: 'Second', head_branch: 'b', base_branch: 'main', state: 'OPEN', draft: false, checks: { total: 0, passed: 0, failed: 0, pending: 0 }, additions: 2, deletions: 0 },
      { number: 3, title: 'Third', head_branch: 'c', base_branch: 'main', state: 'OPEN', draft: false, checks: { total: 0, passed: 0, failed: 0, pending: 0 }, additions: 3, deletions: 0 },
    ]
    /** A daemon whose list and bakes each answer only when the test says. */
    const daemon = () => {
      const lists: ((response: Response) => void)[] = [], bakes = new Map<number, (response: Response) => void>()
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>(resolve => {
        if (init?.method === 'POST') bakes.set(JSON.parse(init.body as string).pr, resolve)
        else lists.push(resolve)
      })))
      return { lists, bakes }
    }
    const open = (uid: string) => {
      const viewer = buildFileViewer('', '/store/.felt/work/steward/steward.md', 'host-c', undefined, undefined, { kind: 'change', bake: { uid, prs: [1, 2, 3] } })
      document.body.append(viewer)
      return viewer
    }
    const button = (viewer: HTMLElement, label: string) => viewer.querySelector<HTMLButtonElement>(`[aria-label^="${label}"]`)!

    it("leaves the PR a replacing page has open when a disposed page's list arrives late", async () => {
      const { lists } = daemon()
      const old = open('STALE')
      disposeFileViewer(old)
      const page = open('STALE')
      page.querySelector<HTMLButtonElement>('[data-pr="2"]')!.click()
      lists[0](new Response(JSON.stringify({ prs: listed })))
      await new Promise(resolve => setTimeout(resolve, 0))
      disposeFileViewer(page)
      expect(open('STALE').querySelector('.change-pr-label')?.textContent, 'the next open re-bakes the PR left open').toBe('#2')
    })

    it('keeps the focus on the step taken, and on the way back once there is no step further', () => {
      daemon()
      const viewer = open('FOCUS')
      viewer.querySelector<HTMLButtonElement>('[data-pr="1"]')!.click()
      button(viewer, 'Next PR').click()
      expect(document.activeElement).toBe(button(viewer, 'Next PR'))
      button(viewer, 'Next PR').click()
      expect(viewer.querySelector('.change-pr-label')!.textContent).toBe('#3')
      expect(document.activeElement, 'past the last PR the way back takes the focus').toBe(viewer.querySelector('.change-pr-back'))
      button(viewer, 'Previous PR').click()
      expect(document.activeElement).toBe(button(viewer, 'Previous PR'))
      disposeFileViewer(viewer)
    })

    it('keeps the focus on its row when the list arrives', async () => {
      const { lists } = daemon()
      const viewer = open('ARRIVE')
      viewer.querySelector<HTMLButtonElement>('[data-pr="2"]')!.focus()
      lists[0](new Response(JSON.stringify({ prs: listed })))
      await vi.waitFor(() => expect(viewer.querySelector('[data-pr="2"]')!.textContent).toContain('Second'))
      expect(document.activeElement).toBe(viewer.querySelector('[data-pr="2"]'))
      disposeFileViewer(viewer)
    })

    it("does not let a slow bake of one PR replace the next PR's reader", async () => {
      changeRenderer.mount.mockImplementation((root: HTMLElement, bundle: { title: string }) => {
        const scroller = document.createElement('div'); scroller.textContent = bundle.title; root.replaceChildren(scroller)
        return { scroller, dispose: vi.fn() }
      })
      const { bakes } = daemon()
      const viewer = open('RACE')
      viewer.querySelector<HTMLButtonElement>('[data-pr="1"]')!.click()
      button(viewer, 'Next PR').click()
      watch.content = null
      bakes.get(2)!(new Response(JSON.stringify({ path: '/cache/pr-2.change.json', report: {} })))
      await vi.waitFor(() => expect(watch.content).not.toBeNull())
      watch.content!(JSON.stringify({ version: 2, title: 'Second', repo: { name: 'r', dir: '/r', forge_url: null }, base: 'a'.repeat(40), head: 'b'.repeat(40), base_ref: 'main', head_ref: 'b', commits: [], files: [], story: null }))
      await vi.waitFor(() => expect(viewer.querySelector('.change-pr-slot')!.textContent).toBe('Second'))
      bakes.get(1)!(new Response(JSON.stringify({ path: '/cache/pr-1.change.json', report: {} })))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(viewer.querySelector('.change-pr-label')!.textContent).toBe('#2')
      expect(viewer.querySelector('.change-pr-slot')!.textContent).toBe('Second')
      disposeFileViewer(viewer)
    })
  })
  it('gives a live-arriving image its own full-resolution URL after the strip thumbnail', () => {
    const thumbnail = buildFileViewer('', '/growth.png', 'host-a', undefined, undefined, { thumbnail: true })
    const reader = buildFileViewer('', '/growth.png', 'host-a')
    const thumbImage = thumbnail.querySelector('img')!
    const stageImage = reader.querySelector('.kbn-fileview-image') as HTMLImageElement

    expect(thumbImage.src).toContain('/api/v1/file?path=%2Fgrowth.png&origin=host-a')
    const thumbnailUrl = new URL(thumbImage.src)
    const stageUrl = new URL(stageImage.src)
    expect(stageImage.decoding).toBe('sync')
    expect(stageUrl.searchParams.get('presentation')).toBe('stage')
    stageUrl.searchParams.delete('presentation')
    expect(stageUrl.href).toBe(thumbnailUrl.href)
    expect(stageImage).not.toBe(thumbImage)

    disposeFileViewer(thumbnail)
    disposeFileViewer(reader)
  })
  it('releases a thumbnail image source when its body is unmounted', () => {
    const viewer = buildFileViewer('', '/plot.svg', 'host-a', undefined, undefined, { thumbnail: true })
    const image = viewer.querySelector('img')!
    expect(image.hasAttribute('src')).toBe(true)
    disposeFileViewer(viewer)
    expect(image.hasAttribute('src')).toBe(false)
  })
  it('draws a PDF thumbnail as a glyph without creating a native viewer, while reading its title', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('%PDF-1.4 /Title (A paper)', { headers: { ETag: 'pdf-preview' } })))
    const onThumbnailSource = vi.fn(), onState = vi.fn()
    const viewer = buildFileViewer('', '/paper.pdf', 'host-a', undefined, undefined, { thumbnail: true, onThumbnailSource, onState })
    expect(viewer.querySelector('iframe')).toBeNull()
    expect(viewer.querySelector('.kbn-thumbnail-kind')?.textContent).toBe('▧')
    expect(viewer.querySelector('.kbn-thumbnail-name')?.textContent).toBe('paper.pdf')
    await vi.waitFor(() => expect(onThumbnailSource).toHaveBeenCalled())
    expect(onState).toHaveBeenCalledWith({ status: 'ready' })
    disposeFileViewer(viewer)
  })
  it('draws a page declared remote as a card naming its site, in no frame', async () => {
    const source = '<!doctype html><html><head><title>Deck</title><meta name="shuttle-page" content="https://talks.example.org/deck/"></head><body><iframe src="https://talks.example.org/deck/"></iframe></body></html>'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(source, { headers: { ETag: 'remote-preview' } })))
    const thumb = new Thumbnail({ key: 'deck', shuttleBase: '', file: { fullPath: '/tapestry.html', owner: 'host-a', basename: 'tapestry.html' }, fallback: '', priority: () => 1, distance: () => 0 })
    thumb.mount()
    await vi.waitFor(() => expect(thumb.state).toBe('live'))
    const body = thumb.body!
    expect(body.querySelector('iframe')).toBeNull()
    expect([...body.classList]).toEqual(expect.arrayContaining(['ws-thumbnail-body', 'kbn-thumbnail-remote']))
    expect(body.classList.contains('kbn-thumbnail-html')).toBe(false)
    expect(body.querySelector('.kbn-thumbnail-kind')?.textContent).toBe('▣')
    expect(body.querySelector('.kbn-thumbnail-duration')?.textContent).toBe('talks.example.org')
    thumb.dispose()
  })
  it('opens a page in a tab at the public page it declares, reading its head when it has not been read, and anything else at its bytes', async () => {
    const declares = '<!doctype html><head><meta name="shuttle-page" content="https://talks.example.org/deck/"></head><body></body>'
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(/deck|notes\.md/.test(decodeURIComponent(url)) ? declares : '<!doctype html><p>Notes</p>', { status: 206 })))
    expect(await fileTabUrl('', '/deck.html', 'host-a')).toBe('https://talks.example.org/deck/')
    expect(await fileTabUrl('', '/notes.html', 'host-a', '#fit')).toBe('/api/v1/file?path=%2Fnotes.html&origin=host-a#fit')
    // Only an HTML page declares one: a note quoting the tag opens as itself.
    expect(await fileTabUrl('', '/notes.md', 'host-a')).toBe('/api/v1/file?path=%2Fnotes.md&origin=host-a')
  })
  it('shows the served file in place of a declared page that lands on the board\'s own origin', async () => {
    const viewer = buildFileViewer('', '/talk.html', 'host-a', undefined, undefined, { kind: 'html', active: true })
    document.body.append(viewer)
    watch.content!('<!doctype html><head><meta name="shuttle-page" content="https://bounce.example.org/go"></head><body><p>Here</p></body>')
    const remote = viewer.querySelector('iframe')!
    expect(remote.getAttribute('src')).toBe('https://bounce.example.org/go')
    // The redirect ended on a document the board can read.
    Object.defineProperty(remote, 'contentDocument', { value: { URL: 'http://localhost:3000/' } })
    remote.dispatchEvent(new Event('load'))
    const served = viewer.querySelector('iframe')!
    expect(served.hasAttribute('src')).toBe(false)
    expect(served.srcdoc).toContain('<p>Here</p>')
    expect(served.getAttribute('sandbox')).not.toContain('allow-same-origin')
    disposeFileViewer(viewer)
  })
  it('sends full thumbnail source to title metadata but only lightweight markup to the frame', async () => {
    const source = `<title>Full report</title><body><img src="data:image/png;base64,${'a'.repeat(100000)}"><script>run()</script><h1>Report</h1>${'body '.repeat(20000)}`
    vi.stubGlobal('fetch', vi.fn(async () => new Response(source, { headers: { ETag: 'preview-test' } })))
    const onThumbnailSource = vi.fn()
    const viewer = buildFileViewer('', '/preview.html', 'host-a', undefined, undefined, { thumbnail: true, onThumbnailSource })
    await vi.waitFor(() => expect(onThumbnailSource).toHaveBeenCalledWith(source, 'preview-test'))
    const frame = viewer.querySelector('iframe')!
    expect(frame.srcdoc.length).toBeLessThan(50000)
    expect(frame.srcdoc).not.toContain('run()')
    expect(frame.srcdoc).not.toContain('a'.repeat(1000))
    disposeFileViewer(viewer)
  })
  it.each([
    '<!doctype html><html><head><style>img { max-width: 42%; }</style></head><body><img width="3000" height="600"></body></html>',
    '<html><body><svg width="3000"></svg></body></html>',
    '<!doctype html><img width="3000">',
    '<base href="assets/"><video width="3000"></video>',
  ])('installs overridable, idempotent media defaults in HTML: %s', html => {
    const source = htmlWithBase(html, 'https://board.test/report.html')
    const doc = new DOMParser().parseFromString(source, 'text/html')
    expect(doc.querySelector('[data-shuttle-media-fit]')?.textContent).toBe('@layer shuttle-media-fit { :where(img, svg, video, canvas) { max-width: 100%; height: auto; } }')
    expect(doc.querySelector('img,svg,video')?.getAttribute('width')).toBe('3000')
    expect(new DOMParser().parseFromString(htmlWithBase(source, 'https://board.test/report.html'), 'text/html').querySelectorAll('[data-shuttle-media-fit]')).toHaveLength(1)
    if (html.includes('<style>')) expect([...doc.querySelectorAll('style')].at(-1)?.textContent).toBe('img { max-width: 42%; }')
  })
  it('resolves sibling and nested report assets under the byte-owning host', () => {
    const asset = htmlAssetUrl('https://board.test/api/v1/file?path=%2Fproject%2Freport%20dir%2Findex.html&origin=host-b')
    expect(asset).toBe('https://board.test/api/v1/file-assets/host-b/project/report%20dir/index.html')
    expect(new URL('images/figure.svg', asset).href).toBe('https://board.test/api/v1/file-assets/host-b/project/report%20dir/images/figure.svg')
    const source = htmlWithBase('<!doctype html><body><img src="figure.png"></body>', asset)
    expect(new DOMParser().parseFromString(source, 'text/html').querySelector('base')!.href).toBe(asset)
    const relativeBase = htmlWithBase('<head><base href="assets/"></head>', asset)
    expect(new DOMParser().parseFromString(relativeBase, 'text/html').querySelector('base')!.href).toBe('https://board.test/api/v1/file-assets/host-b/project/report%20dir/assets/')
    expect(htmlWithBase('<base href="https://cdn.test/">', asset)).toContain('https://cdn.test/')
  })
  it('transforms srcdoc before assignment and leaves old HTML visible until replacement load', () => {
    const onState = vi.fn(), onFrame = vi.fn()
    const viewer = buildFileViewer('', '/report.html', 'host-a', onFrame, undefined, {
      transformHtml: (html) => html + '<script>bridge()</script>', onState, quietLoading: true,
    })
    document.body.append(viewer)
    expect(viewer.querySelector('.kbn-fileview-loading')?.textContent).toBe('')
    watch.content!('<h1>First</h1>')
    const initial = viewer.querySelector('iframe')!
    expect(initial.srcdoc).toContain('<base href=')
    expect(initial.srcdoc).toContain('<script>bridge()</script>')
    expect(onState).not.toHaveBeenCalled()
    initial.dispatchEvent(new Event('load'))
    expect(onState).not.toHaveBeenCalled()
    ready(initial)
    expect(onFrame).toHaveBeenCalledWith(initial, false)
    expect(onState).toHaveBeenLastCalledWith({ status: 'ready' })

    watch.content!('<h1>Second</h1>')
    const next = staged(viewer)
    expect(viewer.querySelector('iframe:not([style])')).toBe(initial)
    expect(initial.srcdoc).toContain('First')
    // Moving a frame reloads it: the staged frame stays where it loaded.
    const moved = new MutationObserver(() => {})
    moved.observe(viewer, { childList: true })
    ready(next)
    expect(moved.takeRecords().flatMap(record => [...record.addedNodes, ...record.removedNodes])).toEqual([initial])
    expect(viewer.querySelector('iframe')).toBe(next)
    expect(onFrame).toHaveBeenLastCalledWith(next, true)
  })

  it('reports a stale HTML copy and ignores late staging events after disposal', () => {
    const onState = vi.fn()
    const viewer = buildFileViewer('', '/report.html', 'host-a', undefined, undefined, { onState })
    document.body.append(viewer)
    watch.content!('First')
    ready(viewer.querySelector('iframe')!)
    const error = new Error('offline')
    watch.error!(error)
    expect(onState).toHaveBeenLastCalledWith({ status: 'error', error, hasContent: true })
    expect(viewer.querySelector('iframe')!.srcdoc).toContain('First')
    watch.content!('Second')
    const staging = staged(viewer)
    disposeFileViewer(viewer)
    onState.mockClear()
    ready(staging)
    expect(onState).not.toHaveBeenCalled()
    expect(watch.stop).toHaveBeenCalledOnce()
  })

  it('disposes an unready initial bridge when refreshed content becomes ready first', async () => {
    const { frameBridge } = await import('./workspace/DocumentBridge')
    const onWeight = vi.fn()
    const removed = vi.spyOn(window, 'removeEventListener')
    const viewer = buildFileViewer('', '/report.html', 'host-a', undefined, undefined, { onWeight })
    document.body.append(viewer)
    watch.content!('First')
    const first = viewer.querySelector('iframe')!
    expect(frameBridge(first)).toBeDefined()
    watch.content!('Changed before initial readiness')
    const next = staged(viewer)
    ready(next)
    expect(frameBridge(first)).toBeUndefined()
    expect(removed.mock.calls.filter(([event]) => event === 'message')).toHaveLength(1)
    expect(viewer.querySelector('iframe')).toBe(next)
    document.body.append(first)
    ready(first)
    expect(onWeight).toHaveBeenCalledTimes(1)
    disposeFileViewer(viewer)
    expect(removed.mock.calls.filter(([event]) => event === 'message')).toHaveLength(2)
    removed.mockRestore()
  })

  it('keeps media weight monotonic despite forged readiness and resets it for new bytes', () => {
    const onWeight = vi.fn()
    const viewer = buildFileViewer('', '/report.html', 'host-a', undefined, undefined, { onWeight })
    document.body.append(viewer)
    watch.content!('<audio src="song.mp3"></audio>')
    const first = viewer.querySelector('iframe')!
    const message = (frame: HTMLIFrameElement, type: string, payload: Record<string, unknown>): void => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: envelope(type, payload) }))
    }
    message(first, 'ready', { media: false })
    message(first, 'media', {})
    message(first, 'ready', { media: false })
    expect(onWeight.mock.calls).toEqual([[2]])
    watch.content!('A light replacement')
    ready(staged(viewer))
    expect(onWeight.mock.calls).toEqual([[2], [1]])
  })

  it('waits for changed recovered HTML to load before declaring it ready', () => {
    const onState = vi.fn()
    const viewer = buildFileViewer('', '/report.html', 'host-a', undefined, undefined, { onState })
    document.body.append(viewer)
    watch.content!('First')
    ready(viewer.querySelector('iframe')!)
    watch.error!(new Error('offline'))
    watch.content!('Changed')
    watch.recover!()
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }))
    ready(staged(viewer))
    expect(onState).toHaveBeenLastCalledWith({ status: 'ready' })
  })

  it('honours the workspace kind for text and HTML suffixes outside the shared suffix sets', () => {
    const text = buildFileViewer('', '/events.jsonl', 'host-a', undefined, undefined, { kind: 'text' })
    watch.content!('{"event":"sent"}')
    expect(text.querySelector('iframe')).toBeNull()
    expect(text.textContent).toContain('"event":"sent"')
    const html = buildFileViewer('', '/report.xhtml', 'host-a', undefined, undefined, {
      kind: 'html', transformHtml: (source) => source + '<script>bridge()</script>',
    })
    watch.content!('<h1>Report</h1>')
    expect(html.querySelector('iframe')!.srcdoc).toContain('<script>bridge()</script>')
  })

  it('reports text readiness and preserves its scroll on changed content or failure', () => {
    const onState = vi.fn(), onText = vi.fn()
    const viewer = buildFileViewer('', '/notes.txt', 'host-a', undefined, onText, { onState })
    watch.content!('one')
    viewer.scrollTop = 123
    watch.content!('two')
    expect(viewer.scrollTop).toBe(123)
    expect(onText).toHaveBeenCalledOnce()
    const error = new Error('file request failed: 404')
    watch.error!(error)
    expect(onState).toHaveBeenLastCalledWith({ status: 'error', error, hasContent: true })
    expect(viewer.textContent).toContain('two')
  })

  it('gives validated PDF bytes to the lazy viewer and reports readiness after its first page', async () => {
    const fetcher = vi.fn(async (_src: string, _init?: RequestInit) => responseWithBlob(`%PDF-1.7 ${'x'.repeat(2 * 1024 * 1024)}`))
    vi.stubGlobal('fetch', fetcher)
    const onState = vi.fn(), onWeight = vi.fn()
    const viewer = buildFileViewer('', '/report.pdf', 'host-a', undefined, undefined, { onState, onWeight })
    await vi.waitFor(() => expect(viewer.querySelector('.pdfViewer')?.textContent).toBe('Rendered PDF pages'))
    expect(fetcher.mock.calls[0][0]).toBe('/api/v1/file?path=%2Freport.pdf&origin=host-a')
    expect(fetcher.mock.calls[0][1]).toMatchObject({ cache: 'no-cache' })
    expect(pdfRenderer.mount).toHaveBeenCalledOnce()
    expect(pdfRenderer.mount.mock.calls[0][0]).toBe(viewer.querySelector('.kbn-fileview-pdf-stage'))
    expect(pdfRenderer.mount.mock.calls[0][1]).toBeInstanceOf(ArrayBuffer)
    expect(onWeight).toHaveBeenCalledWith(2)
    expect(onState).toHaveBeenCalledWith({ status: 'ready' })
    disposeFileViewer(viewer)
    expect(viewer.querySelector('.pdfViewer')).toBeNull()
  })

  it('loads embedded PDFs only from the owning file-assets namespace', async () => {
    const fetcher = vi.fn(async (url: string) => responseWithBlob(url.includes('large.pdf') ? `%PDF-1.7 ${'x'.repeat(2 * 1024 * 1024)}` : '%PDF-1.7 valid bytes'))
    vi.stubGlobal('fetch', fetcher)
    const onWeight = vi.fn()
    const viewer = buildFileViewer('', '/dir/report.html', 'host-a', undefined, undefined, { onWeight })
    document.body.append(viewer)
    watch.content!('<iframe src="./paper.pdf"></iframe>')
    const frame = viewer.querySelector('iframe')!
    const layout = (...sources: string[]) => window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow,
      data: envelope('pdf:layout', { items: sources.map((src, index) => ({ id: `pdf-${index + 1}`, src, x: 8, y: 12 + index * 410, width: 320, height: 400 })) }),
    }))
    layout('./paper.pdf')
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith('/api/v1/file?path=%2Fdir%2Fpaper.pdf&origin=host-a', expect.objectContaining({ cache: 'no-cache' })))
    await vi.waitFor(() => expect(pdfRenderer.mount, viewer.querySelector('.kbn-fileview-embedded-pdf')?.textContent).toHaveBeenCalledOnce())
    layout('./paper.pdf', './large.pdf')
    await vi.waitFor(() => expect(onWeight).toHaveBeenLastCalledWith(4))
    layout('./paper.pdf', './large.pdf', 'https://attacker.test/paper.pdf')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(fetcher).toHaveBeenCalledTimes(2)
    layout('./large.pdf')
    await vi.waitFor(() => expect(onWeight).toHaveBeenLastCalledWith(3))
    disposeFileViewer(viewer)
  })

  it('reloads an embedded PDF when refreshed HTML keeps the same PDF path', async () => {
    let requests = 0
    const fetcher = vi.fn(async (_url: string) => {
      requests++
      return responseWithBlob(requests === 1 ? `%PDF-1.7 ${'x'.repeat(2 * 1024 * 1024)}` : '%PDF-1.7 revised bytes')
    })
    vi.stubGlobal('fetch', fetcher)
    const onWeight = vi.fn()
    const viewer = buildFileViewer('', '/dir/report.html', 'host-a', undefined, undefined, { onWeight })
    document.body.append(viewer)
    const html = '<iframe src="./paper.pdf"></iframe>'
    watch.content!(html)
    const layout = (frame: HTMLIFrameElement): void => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: envelope('pdf:layout', { items: [{ id: 'pdf-1', src: './paper.pdf', x: 8, y: 12, width: 320, height: 400 }] }),
      }))
    }
    let frame = viewer.querySelector('iframe')!
    ready(frame)
    layout(frame)
    await vi.waitFor(() => expect(pdfRenderer.mount).toHaveBeenCalledOnce())
    expect(onWeight).toHaveBeenLastCalledWith(3)

    watch.content!('<h1>Revised report</h1>' + html)
    frame = staged(viewer)
    ready(frame)
    expect(onWeight).toHaveBeenLastCalledWith(1)
    layout(frame)
    await vi.waitFor(() => expect(pdfRenderer.mount).toHaveBeenCalledTimes(2))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[0][0]).toBe(fetcher.mock.calls[1][0])
    expect(new TextDecoder().decode(pdfRenderer.mount.mock.calls[1][1])).toContain('revised bytes')
    expect(onWeight).toHaveBeenLastCalledWith(2)
    disposeFileViewer(viewer)
  })

  it('does not create a PDF viewer when its request settles after disposal', async () => {
    let settle!: (response: Response) => void
    const fetcher = vi.fn((_src: string) => new Promise<Response>(resolve => { settle = resolve }))
    vi.stubGlobal('fetch', fetcher)
    const viewer = buildFileViewer('', '/report.pdf', 'host-a')
    disposeFileViewer(viewer)
    settle(responseWithBlob('%PDF-1.7 body'))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(viewer.querySelector('.pdfViewer')).toBeNull()
    expect(pdfRenderer.mount).not.toHaveBeenCalled()
  })

  it('asks the owner for the bytes a failed image never showed', async () => {
    const statuses: Record<string, number> = { '/broken.png': 200, '/gone.png': 404, '/locked.png': 403 }
    const fetcher = vi.fn(async (src: string, init?: RequestInit) => {
      expect(init?.method).toBe('HEAD')
      return new Response(null, { status: statuses[new URL(src, 'http://x').searchParams.get('path')!] })
    })
    vi.stubGlobal('fetch', fetcher)
    const errors: Record<string, string> = {}
    for (const path of Object.keys(statuses)) {
      const viewer = buildFileViewer('', path, 'host-a', undefined, undefined, { onState: state => { if (state.status === 'error') errors[path] = (state.error as Error).message } })
      viewer.querySelector('img')!.dispatchEvent(new Event('error'))
    }
    await vi.waitFor(() => expect(Object.keys(errors)).toHaveLength(3))
    expect(errors).toEqual({
      '/broken.png': 'image format is not supported by this browser',
      '/gone.png': 'file request failed: 404',
      '/locked.png': 'file request failed: 403',
    })
  })

  it('drops its question to the owner when the viewer goes', async () => {
    // jsdom implements neither; a disposed media viewer calls both.
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    onTestFinished(() => { pause.mockRestore(); load.mockRestore() })
    let asked: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_src: string, init?: RequestInit) => {
      asked = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    }))
    for (const path of ['/slow.png', '/slow.mp4']) {
      asked = undefined
      const viewer = buildFileViewer('', path, 'host-a', undefined, undefined, {})
      viewer.querySelector('img, video')!.dispatchEvent(new Event('error'))
      await vi.waitFor(() => expect(asked).toBeDefined())
      expect(asked!.aborted).toBe(false)
      disposeFileViewer(viewer)
      expect(asked!.aborted).toBe(true)
    }
  })

  it('names an unreadable file it cannot draw from the owner\'s metadata alone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ exists: true, readable: false }))))
    let failure: unknown
    buildFileViewer('', '/Documents/cube.fits', 'host-a', undefined, undefined, { onState: state => { if (state.status === 'error') failure = state.error } })
    await vi.waitFor(() => expect(failure).toBeDefined())
    expect((failure as Error).message).toBe('file request failed: 403')
  })

  it('reports missing PDFs and rejects non-PDF responses before opening the viewer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"missing"}', { status: 404 })))
    const onState = vi.fn()
    const viewer = buildFileViewer('', '/missing.pdf', 'host-a', undefined, undefined, { onState })
    await vi.waitFor(() => expect(onState).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', hasContent: false })))
    expect(viewer.textContent).toContain('404 Not Found')
    expect(onState).not.toHaveBeenCalledWith({ status: 'ready' })

    vi.stubGlobal('fetch', vi.fn(async () => responseWithBlob('<html>error</html>')))
    const invalidState = vi.fn()
    const htmlViewer = buildFileViewer('', '/bad.pdf', 'host-a', undefined, undefined, { onState: invalidState })
    await vi.waitFor(() => expect(invalidState).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: expect.objectContaining({ message: 'file request failed: response is not a PDF' }) })))
    expect(htmlViewer.querySelector('.pdfViewer')).toBeNull()
    expect(pdfRenderer.mount).not.toHaveBeenCalled()
  })
  it('leaves a fitted HTML frame to CSS min-height until content exceeds its box', () => {
    const viewer = buildFileViewer('', '/dir/deck.html', 'host-a', undefined, undefined, { fit: true })
    document.body.append(viewer)
    vi.spyOn(viewer, 'getBoundingClientRect').mockReturnValue({ height: 424.7 } as DOMRect)
    watch.content!('<!doctype html><style>html,body{height:100%}</style>')
    const frame = viewer.querySelector('iframe')!
    ready(frame)
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: envelope('height', { height: 425 }) }))
    expect(viewer.style.height).toBe('')
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: envelope('height', { height: 960 }) }))
    expect(viewer.style.height).toBe('960px')
    disposeFileViewer(viewer)
  })

  it('plays linked audio files inline through one player when no external reference host is wired', () => {
    const created: Array<{ src: string; paused: boolean; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; listeners: Map<string, () => void> }> = []
    class FakeAudio {
      src = ''
      preload = ''
      paused = true
      ended = false
      currentTime = 0
      duration = 100
      listeners = new Map<string, () => void>()
      play = vi.fn(() => { this.paused = false; this.listeners.get('play')?.(); return Promise.resolve() })
      pause = vi.fn(() => { this.paused = true; this.listeners.get('pause')?.() })
      load = vi.fn()
      removeAttribute = vi.fn((name: string) => { if (name === 'src') this.src = '' })
      addEventListener = (type: string, fn: () => void) => { this.listeners.set(type, fn) }
      constructor() { created.push(this) }
    }
    vi.stubGlobal('Audio', FakeAudio)

    const viewer = buildFileViewer('http://hub:4000', '/loom/.felt/life/music/tapestry.html', 'host-a')
    document.body.append(viewer)
    watch.content!('<a href="/tracks/one.mp3">One</a><a href="./two.mp3">Two</a>')
    const frame = viewer.querySelector('iframe')!
    const posted: unknown[] = []
    Object.defineProperty(frame, 'contentWindow', {
      value: { postMessage: (data: unknown) => { posted.push(data) } },
      configurable: true,
    })
    ready(frame)

    window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow,
      data: envelope('references', { candidates: ['/tracks/one.mp3', './two.mp3', 'bare.mp3', './notes.md'] }),
    }))
    const resolvedMsg = posted.find(m => (m as { type?: string })?.type === 'references:resolved') as { payload: { targets: Array<{ candidate: string; audio: boolean }> } }
    expect(resolvedMsg.payload.targets.map(t => t.candidate)).toEqual(['/tracks/one.mp3', './two.mp3'])
    expect(resolvedMsg.payload.targets.every(t => t.audio)).toBe(true)

    // Clicking the link text (select) starts inline playback; clicking again pauses it.
    window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow,
      data: envelope('select', { candidate: '/tracks/one.mp3' }),
    }))
    expect(created).toHaveLength(1)
    expect(created[0].src).toBe('http://hub:4000/api/v1/file?path=%2Ftracks%2Fone.mp3&origin=host-a')
    expect(created[0].paused).toBe(false)

    // Switching to a second track reuses the single player (no layering).
    window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow,
      data: envelope('play', { candidate: './two.mp3' }),
    }))
    expect(created).toHaveLength(1)
    expect(created[0].src).toBe('http://hub:4000/api/v1/file?path=%2Floom%2F.felt%2Flife%2Fmusic%2Ftwo.mp3&origin=host-a')
    expect(created[0].paused).toBe(false)

    // Suspending pauses playback; disposing clears src.
    suspendFileViewer(viewer)
    expect(created[0].paused).toBe(true)
    disposeFileViewer(viewer)
    expect(created[0].src).toBe('')
  })
})

it('weighs a page by its figures: a report with a hundred fills the reader\'s budget alone', () => {
  const figures = (n: number): string => '<img src="f.svg">'.repeat(n)
  expect(pageWeight('<p>prose</p>')).toBe(1)
  expect(pageWeight(figures(9))).toBe(1)
  expect(pageWeight(figures(10) + '<iframe src="deck.html"></iframe>')).toBe(2)
  expect(pageWeight('<video src="v.mp4"></video>')).toBe(2)
  expect(pageWeight(figures(94))).toBe(10)
  expect(pageWeight(figures(400))).toBe(10)
})
