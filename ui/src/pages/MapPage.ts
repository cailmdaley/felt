import { isoDayLocal, localHour } from '../sdk/civilDay.js'
import {
  daemonErrorMessage,
  daemonFetch,
  getDaemonJson,
  isDaemonBooting,
  postDaemonJson,
  responseError,
} from '../board/daemonApi.js'
import { KeymapHelp } from '../board/KeymapHelp.js'
import { MAP_FINGERS, MAP_MOUSE } from '../board/keymap.js'
import { ARCHIVE_FEED, LIVE_FEED } from '../board/archive.js'
import { isCoordinatorWorker } from '../board/swarmTypes.js'
import { RADIUS, key, unworld } from '../map/layout.js'
import '../map/map.css'
import {
  FLIGHT_MS,
  NAMES_ALL,
  STREET_UPP,
  TIER0,
  TIER2,
  ease,
  tierOf,
  visibleRect,
  type Box,
  type Insets,
  type Point,
  type Rect,
  type Viewport,
} from '../map/camera.js'
import {
  centreOn,
  corners,
  distFor,
  ensureVisible,
  fitPlaces,
  limitsFor,
  opening,
  sameView,
  tween,
  uppOf,
  type Place,
  type Scene,
} from '../map/framing.js'
import { limit, nudged, placeAt, screenToTable, settle, squared, tableMoves, tableToScreen, type TableView } from '../map/tableCamera.js'
import {
  IDLE,
  busy,
  doubleTapView,
  pairTapView,
  step,
  type GestureEvent,
  type GestureState,
  type PointerKind,
} from '../map/gestures.js'
import { MapHud, lensKey } from '../map/MapHud.js'
import { pickAt, regionAt, type CityPoint, type PlacedLabel, type RegionLookup } from '../map/pick.js'
import { SelectionSurface } from '../map/SelectionSurface.js'
import { flightBetween, type Flight } from '../map/phone/arc.js'
import { BEACON_INSET, edgeBeacons, type Beacon } from '../map/phone/beacons.js'
import { Compass } from '../map/Compass.js'
import { PhoneDock, type WalkState } from '../map/phone/PhoneDock.js'
import { Walk, type Stop } from '../map/phone/walk.js'
import { asRead, carryStates, collectHosts, hostColor, mergeCompositeSnapshot } from '../map/states.js'
import { SwarmOverlay, type SwarmClusterInput } from '../map/swarmOverlay.js'
import { SwarmPanel } from './SwarmPanel.js'
import type {
  AtlasLayout,
  CityInput,
  CitersResponse,
  ContinentSelection,
  FineTile,
  LandHex,
  LensState,
  LightingMode,
  PickOwner,
  PinSelectionItem,
  PlacedCity,
  PlacedContinent,
  PlacedPlainFiber,
  PlacedRegion,
  TerrainBundle,
  TileOwner,
} from '../map/types.js'
import { blockingDialogOpen } from '../board/views/ViewRegistry.js'
import { readFiber } from '../board/workspace/fiberSource.js'
import { renderMarkdown } from '../board/utils.js'
import { nameAtlas, nameBundle, NoteNames, type NamesAnswer } from '../map/noteNames.js'
import { forgetIndex, searchAtlas, type SearchResult } from '../map/search.js'
import {
  citersView,
  fiberView,
  findDistrict,
  formatCount,
  regionChain,
  selectionView,
  stateWord,
  threadKey,
  threadsIn,
  threadsInRegion,
  type CitersRequest,
  type Target,
  type Section,
  type SelectionView,
} from '../map/selection.js'
import { renderHeader, renderSections, show, type SelectionHandlers } from '../map/selectionDom.js'
import { sign } from '../map/signs.js'
import { notesView, readTend, tidyWords, untendedSection, worthTidying, type Carried, type Tend } from '../map/tend.js'
import { buildFiberTree, type TreeNode } from '../map/tree.js'
import { WorkDock } from '../map/WorkDock.js'
import { homeOf, needsYou, nextNeed, nowView, startPrompt, thinkingNote, visitOf, type StartedWork, type StartPlace, type Visit } from '../map/work.js'
import type { Current, Light, LightKind } from '../map/land/engine.js'
import { dayOfYear } from '../map/land/climate.js'
import { dwellers } from '../map/land/people.js'
import type { TownPlan } from '../map/land/plan.js'
import { Landscape } from '../map/landscape.js'
import type { Finer, World } from '../map/world.js'
import {
  foundSection,
  foundSince,
  Homes,
  openSection,
  waysOut,
  waysSection,
  wayKey,
  type Findings,
  type Found,
  type Step,
  type Way,
} from '../map/findings.js'
import { NameCard, type Told } from '../map/NameCard.js'
import { WayMarks, type WayMark } from '../map/WayMarks.js'
import { footpaths, type Piece } from '../map/ways.js'
import { spread } from '../map/land/spread.js'
import { expandTerrain, type WireTerrain } from '../map/terrainWire.js'
import { worldBuilder } from '../map/worldClient.js'
import {
  CONTINENT_SIZE_TIERS,
  EMPTY_STRING_SET,
  LIVE_FIELDS,
  continentSizeTier,
  farEdge,
  isNightHour,
  SPREAD_LETTERS,
  rimOf,
  spreadAreaWords,
  spreadLetters,
  type LabelEntry,
} from '../map/labels.js'
import { conversationDevice } from '../board/conversationOpening.js'
import { goInRex } from './go.js'
import { openFiber } from './openFiber.js'
import { fiberHref, type PageRoute } from './route.js'

export const MAP_POLL_MS = 30_000
/** The Next tab and the gap under it, px (`.map-next`). */
const NEXT_PX = 54
/** How far above a still finger the words about what is under it stand, px. */
/** Of a scroll that turns the map, the part that counts, and the most of it at once, px. */
const SCROLL_SHARE = 0.5
const SCROLL_MOST = 40
/** From the middle to each of the two fingers a trackpad's twist stands for, px. */
const TRACKPAD_PX = 100
/** Storage key for the view, selection and lens the map comes back to: this tab's, else the last one's. */
/** How brightly the ways out of a place are picked out: all alike, and the others while one is pointed at. */
const WAY_LIT = 0.14
const WAY_DIM = 0.05
const VIEW_KEY = 'fleet-map:view'
/** localStorage key for the threads as they stood when the human last looked away. */
const VISIT_KEY = 'fleet-map:visit'
/** How long the map must be away for a return to it to count as a new look. */
const VISIT_GAP_MS = 10 * 60_000
/** The least time between terrain reads made for threads started since the last one. */
const RECHART_MS = 5 * 60_000
/** The same while work started from the map has yet to appear. */
const RECHART_STARTED_MS = 30_000
/** How long work started from the map is listed while its constitution has not appeared. */
const STARTED_KEPT_MS = 30 * 60_000
/** The closest a place's fit comes: a town's every name shows, its streets still around it. */
const TOWN_UPP = 0.014
/** Spatial grid width (world units) for plain-fiber lookup. */
const WORLD_CHUNK = 24
/** Texels along a side of the finest land. */
const FINEST = 1024
/** How bright a thread's light is where a lens finds nothing. */
const DIMMED = 0.15
/** Max plain-fiber DOM labels placed simultaneously at street zoom. */
const PLAIN_LABEL_POOL = 24
/** How long a first press on Discard waits for the second. */
const DISCARD_ARMED_MS = 4000
/** A region is named from this many CSS px across until it spans the view. */
const COUNTRY_NAMED = 120
/** The letter spacing of a continent's name, in CSS px: its least, and its most when its land is wide. */
const CONTINENT_SPREAD = [0, 6] as const
/** The letter spacing of a country's name, in CSS px: its least, and its most when its land is wide. */
const COUNTRY_SPREAD = [0, 4] as const
/** The widest a place's name of several lines is set, px. */
const AREA_WRAP_MOST = 280

export const TERRAIN_TIMEOUT_MS = 45_000
/** Reads tried before the page offers Retry: the daemon keeps building past a page's timeout, so the next read usually finds the map done. */
const TERRAIN_TRIES = 3
/** Pause before asking again for terrain the daemon said it was refreshing. */
const TERRAIN_REFRESH_MS = 5_000
const TERRAIN_REFRESH_TRIES = 24
/** How long the daemon serves a built terrain before it looks for changes. */
const TERRAIN_KEPT_MS = 120_000
const TERRAIN_TIMEOUT = 'timeout'
/** What the cover says while the first world is on its way. */
const STAGES = { fetch: 'Charting the fleet…', build: 'Raising the land…', draw: 'Lighting the towns…' } as const
const AUTO_LIGHT_MS = 60_000
/** How long after the last keystroke search highlights matching land on the map. */
const SEARCH_LENS_MS = 180
/** How long a mouse rests on a place before its card opens. */
const HOVER_DELAY_MS = 350

export interface MapPageOptions {
  base: string
  route: PageRoute
  navigate(href: string): void
}

/**
 * The Fleet Map page (`/map`): the notes as a world to travel.
 * Fetches terrain from `/api/v1/map/terrain`, has a worker raise the land and
 * its towns, shows them through `Landscape`, lets `gestures.ts` drive the eye
 * from the canvas alone, and polls the composite's live read (`LIVE_FEED`)
 * every 30s with ETag revalidation while visible, reading the archive when a
 * city leaves it.
 */
/** What a press or hover lands on: the end of a way by its number, a label, or what stands or lies there. */
type Picked = { way: number } | { label: LabelEntry } | { item: PinSelectionItem; how: 'ensure'; at?: { x: number; y: number; z: number } }

const rectOf = ({ x, y, w, h }: { x: number; y: number; w: number; h: number }): Rect => ({ x0: x, y0: y, x1: x + w, y1: y + h })

export class MapPage {
  readonly el = document.createElement('div')
  private readonly opts: MapPageOptions
  private readonly canvasHost = document.createElement('main')
  private readonly labelsEl = document.createElement('div')
  private readonly swarmOverlay: SwarmOverlay
  private swarmPanel: SwarmPanel | null = null
  private swarmPanelKey: string | null = null
  private readonly hud: MapHud
  private readonly keymapHelp: KeymapHelp
  private readonly surface: SelectionSurface
  private readonly rdBody = document.createElement('div')
  private readonly searchModal = document.createElement('div')
  private readonly searchInput = document.createElement('input')
  private readonly searchCount = document.createElement('span')
  private readonly searchClose = document.createElement('button')
  private readonly searchList = document.createElement('ul')
  /** What is pointed at on the map, or by a way's row in the panel. */
  private readonly card = new NameCard()
  private readonly toastEl = document.createElement('div')
  private readonly loadingEl = document.createElement('div')
  private readonly loadingMsg = document.createElement('div')
  private readonly retryBtn = document.createElement('button')

  private bundle: TerrainBundle | null = null
  private atlas: AtlasLayout | null = null
  private contMap = new Map<string, PlacedContinent>()
  private tileMap = new Map<string, FineTile>()
  private regionById = new Map<string, PlacedRegion>()
  private l3ByKey = new Map<string, LandHex>()
  private plainFiberById = new Map<string, PlacedPlainFiber>()
  private night = true
  private lighting: LightingMode = 'auto'
  private showNames = false
  private lens: LensState | null = null
  private locked: LensState | null = null
  private pinned: PinSelectionItem | null = null
  private pinnedPos: { x: number; y: number; z: number } | null = null
  /** The desktop panel's view of a thread: its page, its active swarm, or the threads around it. */
  private drawerTab: 'thread' | 'nearby' | 'swarm' = 'thread'
  /** A plain fiber read in the surface, over the district it was opened from. */
  private note: Extract<Target, { kind: 'fiber' }> | null = null
  /** The note's rendered body, kept while the same fiber shows. */
  private noteBody: { id: string; el: HTMLElement } | null = null
  /** Active citers list overlay in the sheet, with its fetched rows. */
  private citersState: { req: CitersRequest; loading: boolean; data: CitersResponse | null; error: string | null } | null = null
  private citersReqSeq = 0
  /** What the notes tried, ask and found; read once something shows it. */
  private findings: Findings | null = null
  private findingsAsked = false
  private homesRead: { atlas: AtlasLayout; homes: Homes } | null = null
  /** Where agents go from each place asked about, and the ways shown from the selection. */
  private readonly steps = new Map<string, Promise<Step[]>>()
  private ways: Way[] = []
  /** What the ways on the ground were laid for. */
  private waysKey = ''
  private paths: Piece[] = []
  /** Which of the ways is pointed at, or -1. */
  private pointed = -1
  private readonly wayMarks = new WayMarks()
  /** The surface shows what needs the human and what is running, with nothing selected. */
  private nowOpen = false
  /** The side of the surface shown with nothing selected: work, or the notes themselves. */
  private side: 'now' | 'notes' = 'now'
  private moving = false
  private tendRead: { rows: unknown; tend: Tend } | null = null
  /** The note picked up to be filed elsewhere. */
  private carried: Carried | null = null
  /** The last move, while it can be put back. */
  private moved: { note: Carried; from: string | null; to: string } | null = null
  private readonly carryEl = document.createElement('div')
  /** The form for new work is on its way. */
  private openingForm = false
  private readonly workDock: WorkDock
  private started: StartedWork[] = []
  /** The threads as the human last left them. */
  private visit: Visit | null = null
  private hiddenAt = 0
  /** Whether the threads' states come from the live feed yet, not only the terrain read. */
  private live = false
  private chartedAt = 0
  /** Threads the map was read again for. */
  private readonly chartedFor = new Set<string>()
  /** The selection the surface last drew. */
  private renderedKey = ''
  private searchOpen = false
  private searchResults: SearchResult[] = []
  private searchIndex = 0
  private searchPaintRaf: number | null = null
  private searchListTimer: number | undefined
  private searchLensTimer: number | undefined
  private searchPending = false
  private hoverTimer: number | undefined
  private hoverKey = ''

  /** The land and what stands on it; null until the terrain is read. */
  private landscape: Landscape | null = null
  /** Where every note's building stands. */
  private towns: TownPlan | null = null
  /** The towns and states its buildings were last raised for. */
  private populated = ''
  /** What the world on screen was built from (`structureKey`). */
  private worldKey = ''
  /** Builds worlds in a worker; one build is under way at a time. */
  private readonly worlds = worldBuilder()
  private worldBuilding = false
  /** Terrain bundles loaded: continents, areas and links change only with a load. */
  private bundleLoads = 0
  private worldGen = 0
  private lineageRenderedKey = ''
  private level3ByCont = new Map<string, LandHex[]>()
  private plainFiberGrid = new Map<string, PlacedPlainFiber[]>()
  private plainLabelSizes = new Map<string, { w: number; h: number }>()
  private plainLabelPool: Array<{ entry: LabelEntry; txt: HTMLSpanElement; key: string }> = []
  private labelEls: LabelEntry[] = []
  /** The labels the last frame placed, for the picker. */
  private placedLabels: PlacedLabel<LabelEntry>[] = []
  /** The eye: the place it looks at, and from how far. */
  private view: TableView = { x: 0, z: 0, dist: 200, y: 0, turn: 0, tilt: 0 }
  /** The height of the ground a finger took hold of. */
  private held: number | undefined
  /** What a view is framed for, kept until the map's shape or its land changes. */
  private framed: { key: string; scene: Scene; world: TableView | null } | null = null
  private landGen = 0
  private gesture: GestureState = IDLE
  private flight: (Flight & { t0: number }) | null = null
  private worldBox: Box | null = null
  /** Where the land ends, to open on all of it. */
  private coast: Place[] = []
  /** Map px the top bar and the lens chips cover. */
  private hudCover = { top: 0, bottom: 0 }
  /** The top left of the compass. */
  private rose = { x0: 0, y0: 0 }
  private settledKey = ''
  /** The view the last frame drew. */
  private shownView: TableView | null = null
  private labelsKey = ''
  private labelsGen = 0
  private readonly coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
  /** The edge markers and the Next tab, and under a thumb the bar. */
  private readonly dock: PhoneDock
  private readonly compass = new Compass(
    {
      onPress: () => this.fly({ ...(this.flight?.to ?? this.view), turn: 0, tilt: 0 }),
      onDrag: (dx, dy, t) => {
        this.flight = null
        this.dispatch({ type: 'orbit', p: this.middle(), dx, dy, t })
      },
    },
    // Two fingers find by themselves that the map turns; a mouse has to be shown.
    !this.coarse,
  )
  /** What a still finger was told of, and where it is. */
  private asked: { target: Picked; p: Point } | null = null
  private readonly walks: Record<WalkState, Walk> = { ask: new Walk(), working: new Walk(), review: new Walk() }
  /** What a finger's last tap replaced, so the double-tap it may begin can put it back. */
  private beforeTap: string | null = null
  /** The places the breadcrumb names, from the continent down. */
  private crumbTargets: PinSelectionItem[] = []
  private lastFrameMs = 0
  private rafId: number | null = null
  /** The next breath of a map at rest. */
  private breathTimer: number | undefined

  /** The validator of the terrain on screen. */
  private terrainEtag: string | null = null
  private refreshTimer: number | undefined
  private etag: string | null = null
  private pollEpoch = 0
  private readonly pendingVerdicts = new Map<string, 'tempered' | 'composted'>()
  /** The thread whose Discard was pressed once; a second press within DISCARD_ARMED_MS discards it. */
  private armedDiscard: { key: string; timer: number } | null = null
  /** Cities the archive was read for once they left the live read. */
  private readonly archiveAsked = new Set<string>()
  private pollTimer: number | undefined
  private autoLightTimer: number | undefined
  private toastTimer: number | undefined
  private abortController: AbortController | null = null
  private resizeObserver: ResizeObserver | null = null
  private disposed = false

  constructor(opts: MapPageOptions) {
    this.opts = opts
    this.swarmOverlay = new SwarmOverlay(city => this.selectSwarm(city))
    this.keymapHelp = new KeymapHelp(
      () => 'view',
      () => !this.disposed && !this.searchOpen,
      ['Map', MAP_MOUSE, MAP_FINGERS],
    )
    this.hud = new MapHud({
      onCrumb: depth => this.onCrumb(depth),
      onSearch: () => (this.searchOpen ? this.closeSearch() : this.openSearch(this.searchInput.value)),
      onLighting: mode => this.setMode(mode),
      onNames: show => this.setNames(show),
      onSpeed: show => {
        const line = this.landscape?.tell(show)
        if (line) this.el.append(line)
      },
      onShortcuts: () => {
        this.hud.setMenu(false)
        this.keymapHelp.open(this.coarse ? { title: 'Ways to move the map', section: MAP_FINGERS } : undefined)
      },
      onNow: () => (this.nowOpen ? this.clearPin() : this.openNow()),
      onHold: lens => this.toggleLens(lens),
      onMenuChange: () => this.invalidate(),
    }, this.coarse)
    this.workDock = new WorkDock({
      base: opts.base.replace(/\/+$/, ''),
      answered: city => this.onAnswered(city),
      next: key => nextNeed(this.atlas?.fibers ?? [], key),
      go: city => this.select(city, 'search'),
      // The phone's keyboard takes the lower half: the box goes to the top of a full sheet.
      focused: () => {
        if (this.surface.detent !== 'full') this.surface.setDetent('full')
        this.surface.body.scrollTop = 0
      },
    })
    this.surface = new SelectionSurface({
      onClose: () => this.clearPin(),
      onSettle: reframe => this.onSurfaceSettle(reframe),
      onCover: () => this.syncCover(),
    })

    this.dock = new PhoneDock({
      onSearch: () => (this.searchOpen ? this.closeSearch() : this.openSearch(this.searchInput.value)),
      onWalk: state => this.walk(state),
      onNames: show => this.setNames(show),
      onLenses: show => this.showLenses(show),
      onBeacon: ids => {
        const stop = this.stops('ask').find(s => s.id === ids[0])
        if (stop) this.walkTo('ask', stop)
      },
    })

    this.el.className = 'pg-map'
    this.el.classList.toggle('has-dock', this.coarse)
    this.el.dataset.sheet = 'closed'
    document.documentElement.classList.add('map-page')
    this.buildDom()
    this.bindUiEvents()
    this.applyInitialTheme()
  }

  start(): void {
    document.title = 'Fleet Map'
    this.visit = this.readVisit()
    void this.loadTerrain()
    void document.fonts?.ready.then(() => {
      if (!this.disposed) this.forgetLabelSizes()
    })
  }

  dispose(): void {
    this.keepVisit()
    this.disposed = true
    this.keymapHelp.dispose()
    this.worlds.dispose()
    this.names.stop()
    this.stopLoop()
    clearTimeout(this.pollTimer)
    clearTimeout(this.refreshTimer)
    clearInterval(this.autoLightTimer)
    clearTimeout(this.toastTimer)
    clearTimeout(this.armedDiscard?.timer)
    this.cancelSearchWork()
    clearTimeout(this.hoverTimer)
    this.abortController?.abort()
    this.abortController = null

    window.removeEventListener('resize', this.onResize)
    window.visualViewport?.removeEventListener('resize', this.fitSearchToKeyboard)
    window.visualViewport?.removeEventListener('scroll', this.fitSearchToKeyboard)
    window.removeEventListener('keydown', this.onWindowKeydown)
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    document.documentElement.classList.remove('map-page')

    this.landscape?.dispose()
    this.landscape = null
    this.swarmOverlay.dispose()
    this.disposeSwarmPanel()
  }

  private viewportSize(): { width: number; height: number } {
    const w = this.el.clientWidth || window.innerWidth || 1280
    const h = this.el.clientHeight || window.innerHeight || 800
    return { width: Math.max(1, w), height: Math.max(1, h) }
  }

  private applyInitialTheme(): void {
    this.night = isNightHour(localHour())
    this.el.classList.toggle('night', this.night)
  }

  private buildDom(): void {
    this.canvasHost.className = 'map-canvas-host'
    this.canvasHost.setAttribute('aria-label', 'Interactive fleet archipelago')
    this.labelsEl.className = 'map-labels'

    this.hud.setLighting(this.lighting)

    // Selection: the surface's header and body hold the reader
    this.rdBody.className = 'rd-body'
    this.surface.body.append(this.workDock.el, this.rdBody)

    // Search modal
    this.searchModal.className = 'map-search-modal'
    this.searchModal.setAttribute('role', 'dialog')
    this.searchModal.setAttribute('aria-label', 'Search atlas')
    this.searchModal.setAttribute('aria-hidden', 'true')
    const searchBar = document.createElement('div')
    searchBar.className = 'search-bar'
    const findSign = document.createElement('span')
    findSign.className = 'search-slash'
    findSign.append(sign('find'))
    this.searchInput.className = 'map-search-input'
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search threads and notes…'
    this.searchInput.autocomplete = 'off'
    this.searchInput.spellcheck = false
    this.searchCount.className = 'map-search-count'
    this.searchClose.className = 'map-search-close'
    this.searchClose.type = 'button'
    this.searchClose.title = 'Close search (Esc)'
    this.searchClose.setAttribute('aria-label', 'Close search')
    const key = document.createElement('span')
    key.className = 'key'
    key.textContent = 'ESC'
    const word = document.createElement('span')
    word.className = 'word'
    word.textContent = 'Cancel'
    this.searchClose.append(key, word)
    searchBar.append(findSign, this.searchInput, this.searchCount, this.searchClose)
    this.searchList.className = 'map-search-results'
    this.searchList.setAttribute('role', 'listbox')
    this.searchModal.append(searchBar, this.searchList)

    // Tooltip, Toast, Loading overlay
    this.toastEl.className = 'map-toast'
    this.toastEl.setAttribute('role', 'status')
    this.carryEl.className = 'map-carry'
    this.carryEl.setAttribute('role', 'status')
    this.carryEl.hidden = true
    this.loadingEl.className = 'map-loading'
    this.loadingMsg.className = 'map-loading-msg'
    this.loadingMsg.setAttribute('role', 'status')
    this.loadingMsg.textContent = STAGES.fetch
    this.retryBtn.className = 'map-retry'
    this.retryBtn.textContent = 'Retry'
    this.retryBtn.hidden = true
    this.loadingEl.append(this.loadingMsg, this.retryBtn)

    // The top bar comes first in the tab order; its z-index keeps it over the labels.
    this.el.append(
      this.canvasHost,
      this.hud.top,
      this.compass.el,
      this.wayMarks.el,
      this.labelsEl,
      this.swarmOverlay.el,
      this.hud.chips,
      this.dock.edge,
      ...(this.coarse ? [this.dock.bar] : []),
      this.dock.next,
      this.surface.el,
      this.searchModal,
      this.card.el,
      this.carryEl,
      this.toastEl,
      this.loadingEl,
    )
  }

  private bindUiEvents(): void {
    this.bindRows()
    // What a press, a key or an edit opens or closes moves labels, so it draws;
    // typing in search waits for the browser to paint the character before redrawing the map.
    for (const type of ['pointerdown', 'wheel', 'keydown', 'click', 'input']) {
      this.el.addEventListener(
        type,
        e => {
          if ((type === 'keydown' || type === 'input') && e.target instanceof Node && this.searchModal.contains(e.target)) return
          this.invalidate()
        },
        { capture: true, passive: true },
      )
    }
    this.retryBtn.onclick = () => void this.loadTerrain('default')
    this.searchClose.onclick = e => {
      e.stopPropagation()
      this.closeSearch()
    }
    this.searchInput.addEventListener('input', () => this.scheduleSearch())
    this.searchInput.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (this.searchPending) this.flushSearchList()
        if (this.searchResults.length) {
          this.searchIndex = (this.searchIndex + 1) % this.searchResults.length
          this.renderSearchResults()
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (this.searchPending) this.flushSearchList()
        if (this.searchResults.length) {
          this.searchIndex = (this.searchIndex - 1 + this.searchResults.length) % this.searchResults.length
          this.renderSearchResults()
        }
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (this.searchPending) this.flushSearchList()
        if (this.searchResults[this.searchIndex]) this.activateSearchResult(this.searchResults[this.searchIndex])
      }
    })

    document.addEventListener('visibilitychange', this.onVisibilityChange)
    window.addEventListener('keydown', this.onWindowKeydown)
    window.addEventListener('resize', this.onResize)
    window.visualViewport?.addEventListener('resize', this.fitSearchToKeyboard)
    window.visualViewport?.addEventListener('scroll', this.fitSearchToKeyboard)

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.onResize())
      this.resizeObserver.observe(this.el)
    }
  }

  private setLens(value: LensState | null): void {
    if (this.lens === value) return
    this.lens = value
    this.el.classList.toggle('lens-active', Boolean(value))
    this.hud.showLens(value, this.locked)
    this.dock.setLenses(this.el.classList.contains('lenses-open'), Boolean(this.locked))
    this.applyColors()
    this.syncNext()
  }

  private clearLens(): void {
    const wasTend = this.locked?.type === 'tend'
    this.locked = null
    if (this.searchOpen) this.closeSearch()
    else this.setLens(null)
    if (wasTend && this.nowOpen && this.side === 'notes') this.clearPin()
  }

  private toggleLens(lens: LensState): void {
    const prev = this.locked
    const off = lensKey(prev) === lensKey(lens)
    this.locked = off ? null : lens
    if (this.searchOpen) this.closeSearch()
    else this.setLens(this.locked)
    if (off) {
      if (prev?.type === 'tend' && this.nowOpen && this.side === 'notes') this.clearPin()
      return
    }
    if (lens.type === 'tend') {
      this.openNow('notes', this.surface.narrow ? 'peek' : 'full')
      return
    }
    if (prev?.type === 'tend' && this.nowOpen && this.side === 'notes') this.clearPin()
    if (lens.type === 'state' && this.isWalkState(lens.value) && this.stops(lens.value).length === 0) {
      this.showToast(this.emptyWalkMessage(lens.value), 1800)
    } else if (lens.type === 'state' && lens.value === 'resting' && !(this.atlas?.fibers ?? []).some(f => f.state === 'resting')) {
      this.showToast('No threads are resting right now', 1800)
    }
  }

  private isWalkState(state: string | null | undefined): state is WalkState {
    return state === 'ask' || state === 'working' || state === 'review'
  }

  private emptyWalkMessage(state: WalkState): string {
    return state === 'ask' ? 'Nothing is asking for you' : state === 'working' ? 'Nothing is working right now' : 'Nothing is awaiting review'
  }

  /** The lens row above the phone's bar. */
  private showLenses(show: boolean): void {
    this.el.classList.toggle('lenses-open', show)
    this.dock.setLenses(show, Boolean(this.locked))
    this.syncCover()
  }

  // ── Walking what asks, works and awaits review ────────────────────────────

  private stops(state: WalkState): Array<Stop & { at: Place }> {
    return (this.atlas?.fibers ?? []).filter(f => f.state === state).map(f => ({ id: f.id, at: this.standing(f) }))
  }

  private walk(state: WalkState, dir: 1 | -1 = 1): void {
    const stops = this.stops(state)
    const from = screenToTable(this.flight?.to ?? this.view, this.vp(), this.middle())
    const selected = this.surface.isOpen ? (this.pinned?.id ?? null) : null
    const stop = dir > 0 ? this.walks[state].next(stops, from, selected) : this.walks[state].prev(stops, from, selected)
    if (stop) this.walkTo(state, stop)
    else this.showToast(this.emptyWalkMessage(state), 1800)
  }

  private walkTo(state: WalkState, stop: Stop): void {
    const city = this.atlas?.fibers.find(f => f.id === stop.id)
    if (!city) return
    this.walks[state].visit(stop.id)
    if (this.searchOpen) this.closeSearch()
    this.select(city, 'search')
    this.syncNext()
  }

  /** The Next tab shows for an active steppable filter, or beside a panel/sheet whose thread is one of several in the same state. */
  private syncNext(): void {
    const lensState = this.locked?.type === 'state' && this.isWalkState(this.locked.value) ? this.locked.value : null
    const pinnedState = this.pinned && 'state' in this.pinned && this.isWalkState(this.pinned.state) ? this.pinned.state : null
    const sheet = this.el.dataset.sheet ?? 'closed'
    if (lensState) {
      const stops = this.stops(lensState)
      const hidden = this.coarse && sheet === 'full'
      const seen = pinnedState === lensState && this.surface.isOpen ? Math.max(1, this.walks[lensState].seen(stops)) : 0
      this.dock.setNext(!hidden && stops.length > 0 ? { state: lensState, seen, total: stops.length } : null)
      return
    }
    const stops = pinnedState ? this.stops(pinnedState) : []
    this.dock.setNext(
      pinnedState && stops.length > 1 && ['peek', 'panel'].includes(sheet)
        ? { state: pinnedState, seen: Math.max(1, this.walks[pinnedState].seen(stops)), total: stops.length }
        : null,
    )
  }

  /** The markers on the map's edge for the threads that ask and lie beyond it. */
  private beacons(): Beacon[] {
    const r = this.visibleRect()
    // Markers stay clear of the Next tab over a sheet, and beside a panel of the compass and the tab above it.
    const next = this.dock.next.hidden ? 0 : NEXT_PX
    const open = r && { ...r, y1: r.y1 - (this.coarse ? next : 0) }
    const taken = this.coarse || !r ? null : { ...this.rose, y0: this.rose.y0 - next, x1: r.x1, y1: r.y1 }
    return open && !this.searchOpen ? edgeBeacons(this.stops('ask'), this.view, this.vp(), open, taken) : []
  }

  private readonly names = new NoteNames(
    async (under, signal) => {
      const query = under === null ? '' : `?under=${encodeURIComponent(under)}`
      const resp = await daemonFetch(`${this.opts.base.replace(/\/+$/, '')}/api/v1/map/names${query}`, { signal })
      if (!resp.ok) throw new Error(await responseError(resp, 'Could not load note names'))
      return (await resp.json()) as NamesAnswer
    },
    () => {
      if (this.disposed || !this.bundle) return
      this.bundle = nameBundle(this.bundle, this.names.known)
      if (!this.atlas) return
      nameAtlas(this.atlas, this.names.known)
      forgetIndex(this.atlas)
      const note = this.note && this.names.known.get(this.note.id)
      if (this.note && note) this.note = { ...this.note, name: note.name }
      this.renderSelection()
      for (const w of this.ways) if (w.target.kind === 'fiber' || w.target.kind === 'thread') w.name = this.homes!.name(w.note)
      if (this.asked) this.tell(this.asked.target, this.asked.p, true)
      if (this.searchOpen) this.scheduleSearch(this.searchIndex)
      this.labelsKey = ''
      this.invalidate()
    },
  )

  /** Asks for the names of what is selected, and of the notes in view once the map is close enough to write them. */
  private wantNames(): void {
    if (!this.atlas) return
    // A mouse names whatever it hovers, at any zoom; a phone reads only the part in hand.
    if (!this.coarse) return this.names.all()
    const ids = [this.pinned?.id, this.note?.id]
    if (this.upp() <= STREET_UPP) {
      const vp = this.vp()
      for (const f of this.plainInView(vp, STREET_UPP)) ids.push(f.id)
      for (const f of this.atlas.fibers) if (this.near(f, vp, STREET_UPP)) ids.push(f.id)
    }
    this.names.want(ids)
  }

  /**
   * Draws the map from the browser's stored copy when it has one, however old,
   * and from the daemon otherwise. {@link refreshTerrain} brings a stored copy
   * up to date once its world stands.
   */
  private async loadTerrain(cache: RequestCache = 'force-cache'): Promise<void> {
    if (this.disposed) return
    // A world on screen stays there while the next one loads.
    this.loadingEl.hidden = Boolean(this.atlas)
    this.retryBtn.hidden = true
    this.loadingMsg.textContent = STAGES.fetch

    this.abortController?.abort()
    const owner = new AbortController()
    this.abortController = owner

    for (let tries = 1; ; tries++) {
      try {
        const { data, etag } = await this.readTerrain(owner.signal, cache)
        if (this.disposed || this.abortController !== owner) return
        this.drawTerrain(data, etag)
        return
      } catch (err) {
        if (this.disposed || owner.signal.aborted) return
        const timedOut = err === TERRAIN_TIMEOUT
        if (timedOut && tries < TERRAIN_TRIES) {
          this.loadingMsg.textContent = 'Still charting: the first map of a large store takes a while…'
          continue
        }
        // Whatever stands is worth more than the reason it could not be replaced.
        if (this.atlas) return
        this.loadingEl.hidden = false
        this.loadingMsg.textContent = timedOut
          ? `Timed out loading fleet map after ${(TERRAIN_TIMEOUT_MS * TERRAIN_TRIES) / 1000}s.`
          : isDaemonBooting(err)
            ? 'The daemon is starting…'
            : `Could not load fleet map: ${daemonErrorMessage(err)}`
        this.retryBtn.hidden = false
        return
      }
    }
  }

  private async readTerrain(
    signal: AbortSignal,
    cache: RequestCache,
  ): Promise<{ data: TerrainBundle; etag: string | null; stale: boolean }> {
    const ctrl = new AbortController()
    const onAbort = () => ctrl.abort(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = window.setTimeout(() => ctrl.abort(TERRAIN_TIMEOUT), TERRAIN_TIMEOUT_MS)
    try {
      const url = `${this.opts.base.replace(/\/+$/, '')}/api/v1/map/terrain`
      const resp = await daemonFetch(url, { signal: ctrl.signal, cache })
      if (!resp.ok) throw new Error(await responseError(resp, 'Could not load map terrain'))
      return {
        data: expandTerrain((await resp.json()) as WireTerrain),
        etag: resp.headers?.get('ETag') ?? null,
        stale: resp.headers?.get('X-Shuttle-Cache') === 'stale',
      }
    } catch (err) {
      throw ctrl.signal.reason === TERRAIN_TIMEOUT ? TERRAIN_TIMEOUT : err
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }

  private drawTerrain(read: TerrainBundle, etag: string | null): void {
    const data = this.names.take(read)
    // What the feed said last stands until its next answer; a terrain read can be older.
    const live = new Map(this.live ? this.bundle?.cities.map(c => [c.id, c]) : [])
    this.bundle = {
      ...data,
      continents: Array.isArray(data.continents) ? data.continents : [],
      areas: Array.isArray(data.areas) ? data.areas : [],
      cities: Array.isArray(data.cities)
        ? data.cities.map(n => ({
            ...asRead(n),
            ...(live.has(n.id) ? Object.fromEntries(LIVE_FIELDS.map(k => [k, live.get(n.id)![k as keyof CityInput]])) : {}),
          }))
        : [],
      areaLinks: Array.isArray(data.areaLinks) ? data.areaLinks : [],
      domainLinks: Array.isArray(data.domainLinks) ? data.domainLinks : [],
    }
    this.bundleLoads++
    // The notes changed: what they say is read again when it is next shown.
    this.findingsAsked = false
    this.steps.clear()
    this.terrainEtag = etag
    // The bundle's thread states are as old as it is, so the next poll reads them all.
    this.etag = null
    this.pollEpoch++

    if (!this.openLandscape()) {
      this.loadingMsg.textContent = 'WebGL is unavailable in this environment.'
      this.retryBtn.hidden = true
      return
    }

    this.assemble()
    if (this.atlas) this.scheduleCompositePoll(true)
  }

  /**
   * Asks the daemon whether the terrain on screen is current, draws the newer
   * one if not, and asks again while the daemon says it is refreshing its own.
   * A failed read leaves the map as it stands. Returns whether it will ask again.
   */
  private async refreshTerrain(tries = TERRAIN_REFRESH_TRIES): Promise<boolean> {
    if (this.disposed) return false
    this.chartedAt = Date.now()
    clearTimeout(this.refreshTimer)
    const owner = new AbortController()
    this.abortController = owner
    try {
      const { data, etag, stale } = await this.readTerrain(owner.signal, 'default')
      if (this.disposed || this.abortController !== owner) return false
      if (etag && etag !== this.terrainEtag) this.drawTerrain(data, etag)
      if (stale && tries > 1) {
        this.refreshTimer = window.setTimeout(() => void this.refreshTerrain(tries - 1), TERRAIN_REFRESH_MS)
        return true
      }
    } catch {
      // The standing map is still the best one here.
    }
    return false
  }

  /** Reads the terrain after a note moved: at once, and again when a build from before the move is let go. */
  private async redrawMoved(): Promise<void> {
    if ((await this.refreshTerrain()) || this.disposed) return
    clearTimeout(this.refreshTimer)
    this.refreshTimer = window.setTimeout(() => void this.refreshTerrain(), TERRAIN_KEPT_MS)
  }

  /** Puts the canvas on the page; false where there is no WebGL2. Shaders compile while the worker raises the land. */
  private openLandscape(): boolean {
    if (this.landscape) return true
    try {
      this.landscape = new Landscape(this.coarse, stillness(), () => this.invalidate(), () => this.settled())
    } catch (err) {
      console.error(err)
      return false
    }
    this.landscape.turn(dayOfYear(new Date()))
    this.landscape.canvas.className = 'map-canvas'
    this.canvasHost.replaceChildren(this.landscape.canvas)
    this.landscape.resize(this.vp())
    return true
  }

  /** The view this tab saved, or on a phone the one its last tab did. */
  private savedView(): string {
    return sessionStorage.getItem(VIEW_KEY) || localStorage.getItem(VIEW_KEY) || 'null'
  }

  /**
   * Shows the bundle: a new world when the fleet's structure changed, and
   * what its threads are doing every time.
   */
  private assemble(): void {
    if (!this.bundle || !this.landscape) return
    const worldKey = this.structureKey()
    if (worldKey !== this.worldKey) this.requestWorld(worldKey)
    if (!this.atlas) return
    this.restate()
    this.dress(false)
    this.invalidate()
  }

  /**
   * Builds the world for structure `key` off the page's thread, unless a build
   * is under way. When it lands it replaces the standing world if the structure
   * still holds; if the structure moved meanwhile, it is dropped and the newest
   * structure built. Its towns and its finer land follow.
   */
  private requestWorld(key: string): void {
    if (this.worldBuilding) return
    this.worldBuilding = true
    this.loadingMsg.textContent = STAGES.build
    let placed: Promise<void> = this.worlds
      .build({ bundle: this.bundle!, finest: FINEST }, part => {
        // Not before the world it belongs to stands.
        placed = placed.then(() => (this.worldKey === key ? this.refine(part) : undefined)).catch(console.error)
      })
      .then(async world => {
        if (!this.disposed && this.structureKey() === key) await this.landscape?.prepare(world.land)
        return world
      })
      .then(
        world => {
          this.worldBuilding = false
          if (this.disposed || !this.landscape) return
          const now = this.structureKey()
          if (now !== key) {
            if (now !== this.worldKey) this.requestWorld(now)
            return
          }
          const first = !this.atlas
          try {
            if (first) {
              this.hud.setLighting('auto')
              this.setMode('auto')
            }
            this.placeWorld(world)
            this.worldKey = key
            this.restate()
            this.dress(true, !first)
            if (first) this.showWorld()
            else this.invalidate()
          } catch (err) {
            if (first) this.failWorld(err)
            else throw err
          }
        },
        (err: unknown) => {
          this.worldBuilding = false
          if (this.disposed) return
          if (this.landscape) {
            const now = this.structureKey()
            if (now !== key && now !== this.worldKey) {
              this.requestWorld(now)
              return
            }
          }
          if (!this.atlas) this.failWorld(err)
        },
      )
  }

  /** Says on the cover why the first world did not come up. */
  private failWorld(err: unknown): void {
    if (this.disposed) return
    console.error(err)
    // Retry builds the world again from the start.
    this.atlas = null
    this.worldKey = ''
    this.loadingEl.hidden = false
    this.loadingMsg.textContent = `Could not chart the fleet: ${err instanceof Error ? err.message : String(err)}`
    this.retryBtn.hidden = false
  }

  /** Brings the first world on screen: finds the view, draws it behind the cover, then lifts the cover and starts the polls. */
  private showWorld(): void {
    this.loadingMsg.textContent = STAGES.draw
    this.onResize()
    if (!this.restoreView()) this.setView(opening(this.coast, this.mainlands(), this.framing().scene) ?? this.view)
    this.landscape!.draw(performance.now(), this.view)
    this.shownView = this.view
    this.loadingEl.hidden = true
    this.bindCanvas()
    this.onResize()
    this.createLabels()
    if (this.pinned) this.syncCrumbs()
    this.invalidate()
    this.scheduleCompositePoll(true)
    void this.refreshTerrain()
    clearInterval(this.autoLightTimer)
    this.autoLightTimer = window.setInterval(() => {
      if (this.lighting === 'auto') this.setMode('auto')
    }, AUTO_LIGHT_MS)
  }

  /** What the world is built from: the loaded bundle, each thread's place in it, whether it lives, and the machines gone silent. */
  private structureKey(): string {
    const cities = this.bundle!.cities.map(c => [
      c.id,
      c.uid || c.id,
      c.continent,
      c.area,
      c.parent,
      c.depth,
      c.createdAt,
      c.isOrchestrator,
      c.state === 'closed',
    ])
    const silent = Object.entries(this.bundle!.origins ?? {})
      .filter(([, o]) => o.stale)
      .map(([host]) => host)
    return JSON.stringify([this.bundleLoads, cities, silent])
  }

  /** Carries the bundle's thread states onto the standing atlas. */
  private restate(): void {
    carryStates(this.atlas!, this.bundle!)
    this.labelsGen++
  }

  /** Takes a world: its land, its towns when they have come, and the ways to look things up in it. */
  private placeWorld({ atlas, land, towns }: World): void {
    this.worldGen++
    this.lineageRenderedKey = ''
    this.plainLabelSizes.clear()
    // Names can come in while the world is built.
    nameAtlas(atlas, this.names.known)
    this.atlas = atlas
    this.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    this.regionById = new Map(atlas.regions.map(r => [r.id, r]))
    this.l3ByKey = new Map(atlas.cells.map(m => [key(m), m]))
    this.level3ByCont = new Map()
    for (const m of atlas.cells) {
      const cells = this.level3ByCont.get(m.continent)
      if (cells) cells.push(m)
      else this.level3ByCont.set(m.continent, [m])
    }
    this.plainFiberById = new Map(atlas.plainFibers.map(f => [f.id, f]))
    this.wantNames()
    this.tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    this.worldBox = this.boxOf(atlas.tiles)
    this.coast = atlas.tiles.filter(t => t.coast).map(t => ({ x: t.x, y: 0, z: t.z }))
    this.towns = towns ?? null
    this.populated = ''
    this.landGen++
    // The towns first, so that the forest grows round them at once.
    this.populate()
    this.landscape!.setLand(land)
    this.gridPlain()
  }

  /** A finer land under the world on screen, or the towns that belong on it. */
  private async refine({ land, towns }: Finer): Promise<void> {
    const { worldGen } = this
    if (land) await this.landscape!.prepare(land)
    if (this.disposed || worldGen !== this.worldGen) return
    if (land) {
      this.landscape!.setLand(land)
      this.landGen++
    }
    if (towns) {
      this.towns = towns
      this.populated = ''
      this.populate()
    }
    this.invalidate()
  }

  /** The buildings stand: the lights, names and selection go where they are. */
  private settled(): void {
    if (this.disposed || !this.atlas) return
    this.gridPlain()
    if (this.pinned) this.refreshPinnedSelection(false)
    void this.layWays()
    this.applyColors()
    this.createLabels()
    this.invalidate()
  }

  /** Puts every note in its building, each thread's by what it is doing. */
  private populate(): void {
    if (!this.towns || !this.atlas) return
    // A poll that changes nothing leaves a resting map asleep.
    const key = [this.worldGen, this.landGen, ...this.atlas.fibers.map(f => f.state)].join()
    if (key === this.populated) return
    this.populated = key
    const tree = this.tend()?.tree
    this.landscape!.setTowns(
      this.towns,
      dwellers(this.atlas, id => tree?.byId.get(id)?.recency ?? 0),
    )
  }

  /** Buckets the plain notes by where they stand, to find the ones in view. */
  private gridPlain(): void {
    this.plainFiberGrid = new Map()
    for (const f of this.atlas!.plainFibers) {
      const at = this.standing(f)
      const ck = `${Math.floor(at.x / WORLD_CHUNK)},${Math.floor(at.z / WORLD_CHUNK)}`
      const bucket = this.plainFiberGrid.get(ck)
      if (bucket) bucket.push(f)
      else this.plainFiberGrid.set(ck, [f])
    }
  }

  /** The buildings, lights and labels that say what threads are doing, on the standing world. */
  private dress(worldRebuilt: boolean, attachLabels = true): void {
    const atlas = this.atlas!
    this.hud.setChips(atlas.continents.some(c => Boolean(c.shared)))
    const working = atlas.fibers.filter(f => f.state === 'working').length
    const ask = atlas.fibers.filter(f => f.state === 'ask').length
    const review = atlas.fibers.filter(f => f.state === 'review').length
    this.hud.setCounts({ working, ask, review })
    this.hud.setNow(needsYou(atlas.fibers).length > 0)
    this.dock.setAny({ ask: ask > 0, working: working > 0 })
    this.syncHosts()
    this.populate()
    if (attachLabels) this.createLabels()
    this.applyColors()
    this.syncNext()
    if (this.pinned) this.refreshPinnedSelection(worldRebuilt)
    else if (this.nowOpen) this.renderSelection()
    // An open search reads threads' states and hosts afresh
    if (this.searchOpen) this.scheduleSearch(this.searchIndex)
  }

  private matches = (n: PickOwner | null | undefined): boolean => {
    const lens = this.lens
    if (!lens) return true
    if (!n) return false
    if (lens.type === 'shared') return Boolean(n.shared)
    if (lens.type === 'search') {
      if (n.isTile) return lens.contIds.has(n.continent) || (Boolean(n.id) && lens.areaIds.has(n.id!))
      if (n.isPlainFiber) {
        return lens.areaIds.has(n.regionId) || lens.areaIds.has(n.area) || lens.contIds.has(n.continent)
      }
      return (
        lens.cityIds.has(n.id) ||
        lens.areaIds.has(n.area) ||
        (Boolean(n.regionId) && lens.areaIds.has(n.regionId!)) ||
        lens.contIds.has(n.continent)
      )
    }
    if (lens.type === 'tend') {
      const tend = this.tend()
      if (!tend) return false
      if (n.isPlainFiber) return tend.untended.has(n.id)
      if (!n.isTile) return false
      const node = n.id ? tend.tree.byId.get(n.id) : undefined
      return Boolean(node && worthTidying(tend.under(node)))
    }
    if (n.isTile || n.isPlainFiber) return false
    if (lens.type === 'host') return (n.origin || n.host) === lens.value
    return n.state === lens.value
  }

  /** Lights the threads, and quiets what the lens does not find. */
  private applyColors(): void {
    this.landscape?.showSprawl(this.lens?.type === 'tend')
    this.landscape?.setLights(this.lights())
    this.updateLineageHighlight()
    this.el.classList.toggle('night', this.night)
    // A held lens quiets the places it finds nothing in.
    const lensed =
      this.lens && this.lens.type !== 'shared' && this.lens.type !== 'search' && this.atlas
        ? new Set(
            this.lens.type === 'tend'
              ? this.tend()?.overgrown.map(n => n.continent)
              : this.atlas.fibers.filter(this.matches).map(c => c.continent),
          )
        : null
    for (const l of this.labelEls) {
      if (l.continent) {
        if (!this.lens) l.el.style.opacity = '1'
        else if (this.lens.type === 'shared') l.el.style.opacity = l.continent.shared ? '1' : '.32'
        else if (this.lens.type === 'search') {
          const hitCont = this.lens.contIds.has(l.continent.id) || this.lens.activeContIds.has(l.continent.id)
          const hitArea = Boolean(l.area && (this.lens.areaIds.has(l.area.id) || this.lens.contIds.has(l.continent.id)))
          l.el.style.opacity = (l.kind === 'area' ? hitArea : hitCont) ? '1' : '.28'
        } else {
          l.el.style.opacity = l.kind === 'node' || lensed?.has(l.continent.id) ? '1' : '.32'
        }
      }
    }
    this.invalidate()
  }

  /** The light of every thread that runs or asks; a held lens dims the ones it does not find. Finished and resting ones shine when looked for. */
  private lights(): Light[] {
    const kinds: Partial<Record<PlacedCity['state'], LightKind>> = {
      working: 'working',
      ask: 'ask',
      review: 'review',
      resting: 'resting',
    }
    const pinned = this.pinned ? this.selectionKey(this.pinned) : ''
    const stars = this.newlyFound().map((f): Light => ({ ...this.whereIs(f.note), kind: 'found', size: 2.4 }))
    return stars.concat((this.atlas?.fibers ?? []).flatMap((f): Light[] => {
      const kind = kinds[f.state]
      if (!kind) return []
      const at = this.standing(f)
      const plain = !this.lens || this.lens.type === 'tend'
      const found = !plain && this.matches(f)
      const selected = pinned === this.selectionKey(f)
      if (kind === 'review' && !found && !selected) return []
      if (kind === 'resting' && !(this.lens?.type === 'state' && this.lens.value === 'resting')) return []
      return [{ x: at.x, z: at.z, y: at.y, kind, dim: plain || found ? 1 : DIMMED, selected }]
    }))
  }

  // ── What the notes found, and the ways between them ────────────────────────

  /** Reads what the notes say, the first time something shows it and after they change; what shows it is then drawn again. */
  private wantFindings(): void {
    if (this.findingsAsked) return
    this.findingsAsked = true
    getDaemonJson<Findings>(`${this.opts.base.replace(/\/+$/, '')}/api/v1/map/findings`).then(
      findings => {
        if (this.disposed) return
        this.findings = findings
        this.renderSelection()
        if (this.nowOpen) this.landscape?.setLights(this.lights())
        this.invalidate()
      },
      // The map is whole without them, and the next look asks again.
      () => (this.findingsAsked = false),
    )
  }

  /** What was found since the human last looked, while the surface says so. */
  private newlyFound(): Found[] {
    return this.nowOpen && this.side === 'now' ? foundSince(this.findings?.found ?? [], this.live ? this.visit?.at : undefined) : []
  }

  /** Where a note stands: its building, or that of the nearest place around it. */
  private whereIs(note: string): Place {
    const region = this.homes?.region(note)
    for (const id of [note, region?.id]) {
      const at = id === undefined ? null : this.landscape?.spot(id)
      if (at) return { x: at.x, y: at.top, z: at.z }
    }
    const { x, z } = region ?? this.pinnedPos ?? this.view
    return { x, y: this.groundAt(x, z), z }
  }

  /** Looks notes up on the standing world. */
  private get homes(): Homes | null {
    const { atlas } = this
    if (!atlas) return null
    if (this.homesRead?.atlas !== atlas) this.homesRead = { atlas, homes: new Homes(atlas) }
    return this.homesRead.homes
  }

  /** Where the ways of a place begin or end: in the middle of a region's land, where its name is, or at a note's building. */
  private gateOf(id: string): Place {
    const region = this.regionById.get(id)
    return region ? { x: region.x, y: this.groundAt(region.x, region.z), z: region.z } : this.whereIs(id)
  }

  private stepsFrom(id: string): Promise<Step[]> {
    let asked = this.steps.get(id)
    if (!asked) {
      asked = getDaemonJson<{ to: Step[] }>(`${this.opts.base.replace(/\/+$/, '')}/api/v1/map/steps?from=${encodeURIComponent(id)}`).then(
        ({ to }) => to,
        () => {
          this.steps.delete(id)
          return []
        },
      )
      this.steps.set(id, asked)
    }
    return asked
  }

  /**
   * Lays the ways out of the place selected to where agents go from it. They
   * come when they are worked out, and a newer selection stops the work.
   */
  private async layWays(): Promise<void> {
    const land = this.landscape?.ground
    const { homes, landscape } = this
    const place = this.pinned?.isTile ? (this.pinned.id ?? this.pinned.continent) : this.pinned?.id
    const key = place && land && this.towns ? [this.worldGen, this.landGen, place].join(' ') : ''
    if (key === this.waysKey || !landscape) return
    this.untell()
    this.waysKey = key
    this.ways = []
    this.paths = []
    landscape.setWays([])
    this.wayMarks.set([])
    if (!key || !land || !homes) return
    const going = (): boolean => !this.disposed && this.waysKey === key
    const steps = await this.stepsFrom(place!)
    if (!going()) return
    const ways = (this.ways = waysOut(steps, place!, homes))
    this.renderSelection()
    const most = Math.max(...ways.map(w => w.worn), 1e-6)
    const to = ways.map(w => ({ ...this.gateOf(w.target.kind === 'district' || w.target.kind === 'continent' ? w.target.id : w.note), steps: w.worn }))
    const paths = await spread(
      footpaths(land, this.gateOf(place!), to, worn => ({ worn: 0.22 + 0.33 * Math.sqrt(Math.min(1, worn / most)), lit: WAY_LIT })),
      going,
    )
    if (!paths || !going()) return
    this.paths = paths.pieces
    landscape.setWays(paths.pieces)
    this.wayMarks.set(
      ways.map((way, i): WayMark => {
        const xz = paths.routes[i]
        const route = Array.from({ length: Math.ceil(xz.length / 6) }, (_, k) => ({ x: xz[k * 6], y: this.groundAt(xz[k * 6], xz[k * 6 + 1]), z: xz[k * 6 + 1] }))
        return { at: to[i], route, name: way.name, go: () => this.goTarget(way.target) }
      }),
    )
    this.labelsKey = ''
    this.invalidate()
  }

  // ── What is pointed at ────────────────────────────────────────────────────

  /** Picks out one way among the others, on the land and in the panel; -1 puts it back. */
  private pointAt(i: number): void {
    if (i === this.pointed) return
    this.pointed = i
    this.landscape?.setWays(i < 0 ? this.paths : this.paths.map(p => ({ ...p, lit: p.to.includes(i) ? 1 : WAY_DIM })), true)
    this.markRow()
  }

  /** The panel's row of the way pointed at. */
  private markRow(): void {
    const key = this.pointed < 0 ? '' : wayKey(this.ways[this.pointed])
    for (const li of this.rdBody.querySelectorAll<HTMLElement>('.rd-row-item')) li.classList.toggle('pointed', li.dataset.key === key)
  }

  /** The way out that ends at the place a label names, or -1. */
  private wayTo(l: LabelEntry): number {
    const id = l.kind === 'continent' ? l.continent?.id : l.kind === 'area' ? (l.region?.id ?? l.area?.id) : (l.node?.id ?? l.plain?.id)
    return this.ways.findIndex(w => (w.target.kind === 'district' || w.target.kind === 'continent' ? w.target.id : w.note) === id)
  }

  /** Tell a way's whole name where it ends, and pick it out. */
  private tellWay(i: number, finger: Point | null = null): void {
    this.pointAt(i)
    const bounds = this.visibleRect()
    if (!bounds || !this.wayMarks.count) return
    const { name, where, target } = this.ways[i]
    const city = target.kind === 'thread' ? this.cityFor(target.id) : null
    const told = city ? this.words(city) : { name, places: where, about: '' }
    const label = this.placedLabels.find(({ item }) => this.wayTo(item) === i)
    const rect = label ? rectOf(label.rect) : this.wayMarks.spot(i, this.view, this.vp(), bounds)
    if (rect) this.card.over(rect, bounds, told, label?.item.el ?? this.wayMarks.signOf(i), finger)
  }

  /** Nothing on the map is pointed at. */
  private untell(): void {
    clearTimeout(this.hoverTimer)
    this.hoverTimer = undefined
    this.hoverKey = ''
    this.card.hide()
    this.pointAt(-1)
  }

  /** A mouse over a way's row in the panel picks out its path and tells its end. */
  private bindRows(): void {
    const away = (): void => this.untell()
    this.el.addEventListener('pointerover', e => {
      if (e.pointerType !== 'mouse' || this.canvasHost.contains(e.target as Node)) return
      const key = (e.target as Element).closest<HTMLElement>('.rd-row-item')?.dataset.key
      const i = key ? this.ways.findIndex(w => wayKey(w) === key) : -1
      if (i < 0) away()
      else if (i !== this.pointed) this.tellWay(i)
    })
    this.el.addEventListener('pointerleave', e => e.pointerType === 'mouse' && away())
    this.el.addEventListener('pointerdown', e => !this.canvasHost.contains(e.target as Node) && away())
    this.el.addEventListener('scroll', away, true)
  }

  private setMode(mode: LightingMode): void {
    this.lighting = mode
    this.night = mode === 'night' || (mode === 'auto' && isNightHour(localHour()))
    this.hud.setLighting(mode)
    if (this.landscape) {
      this.landscape.hour = mode === 'auto' ? localHour() : mode === 'night' ? 22 : 10
      this.landscape.turn(dayOfYear(new Date()))
    }
    this.applyColors()
  }

  // ── Camera ────────────────────────────────────────────────────────────────

  private vp(): Viewport {
    const { width, height } = this.viewportSize()
    return { w: width, h: height }
  }

  /** CSS px of map covered by the top bar, the lens chips, and the sheet or panel. */
  private insets(): Insets {
    const cover = this.surface.cover()
    const chipsShown = !(this.surface.narrow && this.surface.isOpen)
    return {
      top: this.hudCover.top,
      right: cover.right,
      bottom: Math.max(cover.bottom, chipsShown ? this.hudCover.bottom : 0),
      left: 0,
    }
  }

  /** The part of the map the HUD, sheet and panel leave, in map px; null when none is left. */
  visibleRect(): Rect | null {
    return visibleRect(this.vp(), this.insets())
  }

  /** World units a CSS px covers at the place the eye looks at. */
  private upp(): number {
    return uppOf(this.view, this.vp())
  }

  /** World units a CSS px covers at `at`: less near the eye, more toward the horizon, endless behind it. */
  private uppAt(at: Place): number {
    const p = tableToScreen(this.view, this.vp(), at, at.y)
    return p ? (this.upp() * p.depth) / this.view.dist : Infinity
  }

  /** What views are framed for now, turned and leaned as the map is, and the one that shows the whole world, facing north. */
  private framing(): { scene: Scene; world: TableView | null } {
    const vp = this.vp()
    const insets = this.insets()
    const key = [vp.w, vp.h, ...Object.values(insets), this.landGen, this.worldGen].join()
    if (this.framed?.key !== key) {
      const heights = this.landscape?.heights ?? (() => 0)
      const box = this.worldBox
      const limits = box
        ? limitsFor(box, vp, insets, heights)
        : { minDist: 1, maxDist: 1e4, minX: -1e4, maxX: 1e4, minZ: -1e4, maxZ: 1e4 }
      const scene = { vp, insets, limits, heights }
      this.framed = { key, scene, world: fitPlaces(this.coast, scene) }
    }
    const { scene, world } = this.framed
    const { turn, tilt } = this.flight?.to ?? this.view
    return { scene: { ...scene, way: { turn, tilt } }, world }
  }

  /** Measure what the top bar and lens chips cover. */
  private measureHud(): void {
    const root = this.el.getBoundingClientRect()
    const top = this.hud.top.getBoundingClientRect()
    const low = [this.hud.chips, this.dock.bar].map(el => el?.getBoundingClientRect()).filter(r => r?.height)
    this.hudCover = {
      top: top.height ? top.bottom - root.top : 0,
      bottom: low.length ? root.bottom - Math.min(...low.map(r => r!.top)) : 0,
    }
    const rose = this.compass.el.getBoundingClientRect()
    this.rose = { x0: rose.left - root.left, y0: rose.top - root.top }
  }

  /** The box around `points`, padded by `pad` and at least `min` across. */
  private boxOf(points: ReadonlyArray<{ x: number; z: number }>, min = 0, pad = RADIUS): Box | null {
    if (!points.length) return null
    let minX = Infinity
    let maxX = -Infinity
    let minZ = Infinity
    let maxZ = -Infinity
    for (const p of points) {
      minX = Math.min(minX, p.x)
      maxX = Math.max(maxX, p.x)
      minZ = Math.min(minZ, p.z)
      maxZ = Math.max(maxZ, p.z)
    }
    const padX = pad + Math.max(0, min - (maxX - minX)) / 2
    const padZ = pad + Math.max(0, min - (maxZ - minZ)) / 2
    return { minX: minX - padX, maxX: maxX + padX, minZ: minZ - padZ, maxZ: maxZ + padZ }
  }

  /** The middle of every country but the smallest islands. */
  private mainlands(): Place[] {
    const all = this.atlas?.continents ?? []
    const land = all.reduce((sum, c) => sum + c.land, 0)
    return all.filter(c => c.land > land * 0.015).map(c => ({ x: c.x, y: 0, z: c.z }))
  }

  private worldView(): TableView | null {
    return this.framing().world
  }

  /** What framing a selection shows: a continent's land, a region's cells/town, or a plain fiber's neighbourhood. */
  private boxFor(item: PinSelectionItem): Box | null {
    if (!this.atlas) return null
    if (item.isContinent)
      return this.boxOf(
        this.atlas.tiles.filter(t => t.continent === item.id),
        12,
      )
    if (item.isPlainFiber) {
      return this.boxOf([this.standing(item)], 4, 1.2)
    }
    if (item.isTile) {
      const id = item.id
      const reg = id ? this.regionById.get(id) : undefined
      if (reg && reg.depth >= 1) {
        const contCells = this.level3ByCont.get(reg.continent) ?? this.atlas.cells
        const cells = contCells.filter(m => {
          if (m.continent !== reg.continent) return false
          const r = this.regionById.get(m.region ?? m.area)
          return r ? reg.pre <= r.pre && r.pre <= reg.post : m.area === reg.id
        })
        if (cells.length) return this.boxOf(cells, Math.min(10, Math.max(4, reg.extent * 1.1)))
        return this.boxOf([reg], 6)
      }
      const found = id ? findDistrict(this.atlas, id) : null
      const town = found ? threadsIn(this.atlas, found.area) : []
      if (town.length)
        return this.boxOf(
          town.map(c => this.standing(c)),
          6,
          1.6,
        )
      const cells = this.atlas.cells.filter(m => m.area === id)
      if (cells.length) return this.boxOf(cells, 10)
      return found ? this.boxOf([found.area], 6) : null
    }
    return null
  }

  /** Where a note's building stands: its floor, or before the towns have come, the ground it will have. */
  private standing(n: { id: string; x: number; z: number }): Place & { top: number; r: number } {
    const at = this.landscape?.spot(n.id)
    if (at) return at
    const y = this.groundAt(n.x, n.z)
    return { x: n.x, y, z: n.z, top: y + 0.12, r: 0.06 }
  }

  /** The height of the ground, or of the sea over it. */
  private groundAt(x: number, z: number): number {
    return this.landscape?.heights(x, z) ?? 0
  }

  private roofOf(n: { id: string; x: number; z: number }): Place {
    const at = this.standing(n)
    return { x: at.x, y: at.top, z: at.z }
  }

  /** Where the selection shows: a building's roof, a continent's name, a region's pin. */
  private pinPlace(): Place | null {
    const pinned = this.pinned
    if (!pinned || !this.pinnedPos) return null
    if (pinned.isContinent) {
      const l = this.labelEls.find(e => e.kind === 'continent' && e.continent?.id === pinned.id)
      return l ? (l.maxChildExtent && l.rim ? farEdge(l.rim, this.view.turn) : l.p) : this.pinnedPos
    }
    return pinned.isTile ? this.pinnedPos : this.roofOf(pinned)
  }

  /** Write the camera now; any flight in progress ends. */
  private setView(v: TableView): void {
    this.flight = null
    this.applyView(v)
  }

  private applyView(v: TableView): void {
    this.view = v
    if (this.compass.show(v)) this.labelsKey = ''
    this.invalidate()
    this.el.dataset.view = `${v.x.toFixed(3)},${v.z.toFixed(3)},${this.upp().toFixed(5)},${v.y.toFixed(3)},${v.turn.toFixed(4)},${v.tilt.toFixed(4)}`
  }

  /**
   * Fly to `to` over FLIGHT_MS; a long way rises and comes down, so the land
   * between is seen. A pointer, a wheel or another flight interrupts it.
   */
  private fly(to: TableView | null): void {
    if (!to || sameView(to, this.view)) return
    this.untell()
    const from = this.view
    const arcs = !stillness()
    this.flight = {
      ...(arcs
        ? flightBetween(from, to, this.vp(), this.worldView()?.dist ?? this.framing().scene.limits.maxDist, FLIGHT_MS)
        : { to, ms: FLIGHT_MS, at: (e: number) => tween(from, to, e) }),
      t0: performance.now(),
    }
    this.invalidate()
  }

  private flyWorld(): void {
    this.fly(this.worldView())
  }

  private onSurfaceSettle(reframe = false): void {
    this.el.dataset.sheet = !this.surface.isOpen ? 'closed' : this.surface.narrow ? this.surface.detent : 'panel'
    this.syncCover()
    if (reframe && !this.surface.narrow) this.keepInView()
  }

  private syncCover(): void {
    this.el.style.setProperty('--cover-right', `${this.surface.cover().right}px`)
    this.el.style.setProperty('--cover-bottom', `${this.surface.cover().bottom}px`)
    this.syncNext()
    // The panel's width moves the chips, which may wrap mid-drag: cover first, then measure.
    this.measureHud()
    this.labelsKey = ''
    this.invalidate()
  }

  private syncHosts(): void {
    if (!this.bundle) return
    this.hud.setHosts(
      collectHosts(this.bundle).filter(h => h !== 'local'),
      hostColor,
    )
    this.hud.showLens(this.lens, this.locked)
  }

  private onCrumb(depth: number): void {
    if (this.surface.narrow && this.surface.detent === 'full') this.surface.setDetent('peek')
    if (depth === 0) {
      this.flyWorld()
      return
    }
    const item = this.crumbTargets[depth - 1]
    if (item) this.select(item, 'fit')
  }

  private regionLookup(): RegionLookup {
    return { l3ByKey: this.l3ByKey, l2ByKey: this.tileMap, regionById: this.regionById }
  }

  /**
   * Name where the map is in the breadcrumb: the full region path (and fiber
   * name) of the selection while it is in sight, else the region chain under
   * the centre of the visible map; at world zoom, the world.
   */
  private syncCrumbs(): void {
    const r = this.visibleRect()
    const world = this.worldView()
    const near = tierOf(this.upp()) > 0 && (!world || this.view.dist < world.dist * 0.8)
    const g = this.pinPlace()
    const at = g && tableToScreen(this.view, this.vp(), g, g.y)
    const inSight = Boolean(near && r && at && at.x >= r.x0 && at.x <= r.x1 && at.y >= r.y0 && at.y <= r.y1)
    const pinned = inSight ? this.pinned : null
    const targets: PinSelectionItem[] = []
    const names: string[] = []

    const pushChain = (regionId: string | undefined): void => {
      if (!this.atlas || !regionId) return
      const chain = regionChain(this.atlas, regionId)
      for (const reg of chain) {
        const sel = reg.depth === 0 ? this.continentSelection(reg.id) : this.districtSelection(reg.id)
        if (sel) {
          targets.push(sel)
          names.push(reg.name)
        }
      }
    }

    if (pinned) {
      if (pinned.isContinent) {
        pushChain(pinned.id)
      } else if (pinned.isTile) {
        pushChain(pinned.id ?? pinned.continent)
      } else {
        const rid = pinned.regionId || pinned.area || pinned.continent
        pushChain(rid)
        // A place's own note goes by the place's name, which is said once.
        if (pinned.id !== rid) {
          targets.push(pinned)
          names.push(pinned.name)
        }
      }
    } else if (r && near) {
      const hit = this.landHitAt({ x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 })
      const reg = hit ? regionAt(hit.point.x, hit.point.z, 44 * this.upp(), this.regionLookup()) : null
      if (reg) pushChain(reg.id)
    }

    this.crumbTargets = targets
    // Names keep clear of the path, which takes as many lines as it needs.
    if (this.hud.setCrumbs(names)) {
      this.labelsKey = ''
      this.invalidate()
    }
  }

  /** The camera came to rest: name the place, and remember the view for coming back. Before a world there is neither. */
  private onSettle(): void {
    if (!this.atlas) return
    this.syncCrumbs()
    this.saveView()
    this.wantNames()
  }

  private continentSelection(id: string | undefined): ContinentSelection | null {
    const cont = id ? this.contMap.get(id) : undefined
    return cont ? { ...cont, isContinent: true } : null
  }

  private districtSelection(regionId: string | undefined): TileOwner | null {
    if (!this.atlas || !regionId) return null
    const reg = this.regionById.get(regionId)
    if (reg && reg.depth >= 1) {
      const c = this.contMap.get(reg.continent)
      const area = c?.areas.find(x => x.id === reg.id)
      return {
        isTile: true,
        level: Math.min(3, reg.depth + 1),
        id: reg.id,
        continent: reg.continent,
        continentName: c?.name ?? reg.continent,
        areaName: reg.name,
        depth: reg.depth,
        parentId: reg.parentId,
        pre: reg.pre,
        post: reg.post,
        mass: reg.mass,
        cities: reg.cities,
        citedBy: reg.subtreeCiters,
        shared: Boolean(c?.shared || reg.shared),
        sampleFibers: area?.sampleFibers || [],
        x: reg.x,
        z: reg.z,
      }
    }
    for (const c of this.atlas.continents) {
      const a = c.areas.find(x => x.id === regionId)
      if (!a) continue
      return {
        isTile: true,
        level: 2,
        id: a.id,
        continent: c.id,
        continentName: c.name,
        areaName: a.name,
        depth: 1,
        parentId: c.id,
        mass: a.mass,
        cities: a.cities,
        citedBy: a.citedBy || 0,
        shared: Boolean(c.shared || a.shared),
        sampleFibers: a.sampleFibers || [],
        x: a.x,
        z: a.z,
      }
    }
    return null
  }

  /**
   * Select `item` and move the camera by the rule for how it was chosen: `fit`
   * frames a place, `ensure` brings the selection into the visible map without
   * zooming, `search` flies to it, `restore` leaves the camera where it is.
   */
  select(
    item: PinSelectionItem,
    how: 'fit' | 'ensure' | 'search' | 'restore',
    at?: { x: number; y: number; z: number },
    tab: 'thread' | 'nearby' | 'swarm' = 'thread',
  ): void {
    this.pinSelection(item, at ?? null, tab)
    if (how === 'restore') return
    const g = this.pinPlace()
    const { scene } = this.framing()
    if (!g || !visibleRect(scene.vp, scene.insets)) return
    const box = how === 'ensure' ? null : this.boxFor(item)
    if (box) {
      const mid: Place = { x: (box.minX + box.maxX) / 2, y: 0, z: (box.minZ + box.maxZ) / 2 }
      mid.y = this.groundAt(mid.x, mid.z)
      const fit = fitPlaces(corners(box, mid.y), scene)
      // A small town fits closer than its names need; stop where a street begins.
      const least = distFor(TOWN_UPP, scene.vp)
      this.fly(fit && fit.dist < least ? centreOn(mid, least, scene) : fit)
    } else if (how === 'search') {
      this.fly(centreOn(g, Math.min(this.view.dist, distFor(NAMES_ALL * 0.8, scene.vp)), scene))
    } else {
      this.fly(ensureVisible(this.view, g, scene))
    }
  }

  private selectionKey(item: PinSelectionItem): string {
    if (item.isContinent) return `continent:${item.id}`
    if (item.isTile) return `district:${item.id ?? ''}`
    if (item.isPlainFiber) return `fiber:${item.id}`
    return `thread:${item.uid || item.id}`
  }

  private itemForKey(key: string): PinSelectionItem | null {
    if (!this.atlas) return null
    const [kind, ...rest] = key.split(':')
    const id = rest.join(':')
    if (kind === 'continent') return this.continentSelection(id)
    if (kind === 'district') return this.districtSelection(id)
    if (kind === 'fiber') return this.plainFiberById.get(id) ?? null
    return this.atlas.fibers.find(f => f.uid === id || f.id === id) ?? null
  }

  private setNames(show: boolean, toast = false): void {
    if (this.showNames === show) return
    this.showNames = show
    this.hud.setNames(show)
    this.dock.setNames(show)
    this.labelsKey = ''
    this.invalidate()
    if (this.atlas) this.saveView()
    if (toast) this.showToast(show ? 'Place names on (N)' : 'Place names off (N)', 1800)
  }

  /** The view goes with the nearest country, so it still looks at the same land if the world is laid out anew. */
  private saveView(): void {
    const { x, z } = this.view
    const off = (c: PlacedContinent): number => Math.hypot(c.x - x, c.z - z)
    const by = this.atlas?.continents.reduce<PlacedContinent | null>((a, c) => (a && off(a) <= off(c) ? a : c), null)
    const saved = JSON.stringify({
      ...this.view,
      by: by && { id: by.id, x: x - by.x, z: z - by.z },
      selection: this.pinned ? this.selectionKey(this.pinned) : this.nowOpen ? `${this.side}:` : null,
      lens: this.locked && this.locked.type !== 'search' ? this.locked : null,
      names: this.showNames,
    })
    try {
      sessionStorage.setItem(VIEW_KEY, saved)
      // Past the tab too: a phone closes those it has no room for, and a new one opens where the map was left.
      localStorage.setItem(VIEW_KEY, saved)
    } catch {
      // Storage refused (private mode, quota): coming back starts from the world.
    }
  }

  /** Come back to the view, selection, lens and names toggle this tab left; false when there is none. */
  private restoreView(): boolean {
    let saved: {
      y: number
      dist: number
      turn?: number
      tilt?: number
      by?: { id: string; x: number; z: number }
      selection: string | null
      lens: LensState | null
      names?: boolean
    } | null = null
    try {
      saved = JSON.parse(this.savedView())
    } catch {
      saved = null
    }
    const by = this.atlas?.continents.find(c => c.id === saved?.by?.id)
    if (!saved?.by || !by || ![saved.by.x, saved.by.z, saved.y].every(Number.isFinite) || !(saved.dist > 0)) return false
    if (typeof saved.names === 'boolean') {
      this.showNames = saved.names
      this.hud.setNames(saved.names)
      this.dock.setNames(saved.names)
    }
    if (saved.lens && !(saved.lens.type === 'state' && saved.lens.value === 'tapestry')) {
      this.locked = saved.lens
      this.setLens(saved.lens)
    }
    const item = saved.selection ? this.itemForKey(saved.selection) : null
    if (item) this.select(item, 'restore')
    else if (saved.selection === 'now:' || saved.selection === 'notes:')
      this.openNow(saved.selection === 'notes:' ? 'notes' : 'now')
    const { y, dist, turn, tilt } = saved
    const [x, z] = [by.x + saved.by.x, by.z + saved.by.z]
    const way = { turn: Number.isFinite(turn) ? turn! : 0, tilt: Number.isFinite(tilt) ? Math.min(1, Math.max(-1, tilt!)) : 0 }
    this.setView(limit({ x, z, y, dist, ...way }, this.framing().scene.limits))
    return true
  }

  /** After the map changes shape: the zoom inside its new limits, the selection inside what is left visible. */
  private keepInView(): void {
    if (!this.worldBox) return
    const { scene } = this.framing()
    let v = limit(this.flight?.to ?? this.view, scene.limits)
    const g = this.pinPlace()
    if (g) v = ensureVisible(v, g, scene)
    if (!sameView(v, this.view)) this.setView(v)
  }

  private readonly onResize = (): void => {
    const { width, height } = this.viewportSize()
    const narrow = this.surface.narrow
    this.surface.resize(width, height)
    // A sheet and a panel read a selection differently; the sheet's peek is measured from what it reads.
    if (narrow !== this.surface.narrow) {
      this.renderSelection()
      if (this.surface.isOpen) this.surface.setDetent(this.surface.detent)
    }
    this.onSurfaceSettle()
    this.forgetLabelSizes()
    this.landscape?.resize(this.vp())
    this.dispatch({ type: 'cancelAll', t: performance.now() })
    this.keepInView()
    this.invalidate()
  }

  private createLabels(): void {
    for (const l of this.labelEls) l.el.remove()
    for (const p of this.plainLabelPool) p.entry.el.remove()
    this.labelEls = []
    this.plainLabelPool = []
    this.placedLabels = []
    this.labelsGen++
    if (!this.atlas) return

    const maxChildByCont = new Map<string, number>()
    for (const r of this.atlas.regions || []) {
      if (r.depth === 1 && r.cells > 0) {
        const prev = maxChildByCont.get(r.continent) ?? 0
        if (r.extent > prev) maxChildByCont.set(r.continent, r.extent)
      }
    }

    for (const c of [...this.atlas.continents].sort((a, b) => b.total - a.total)) {
      const isIslet = c.total < 50
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'continent-label' + (c.shared ? ' shared' : '') + (isIslet ? ' islet' : '')
      const nameEl = document.createElement('span')
      nameEl.className = 'cl-name'
      nameEl.replaceChildren(
        ...[...c.name].map(ch => Object.assign(document.createElement('span'), { textContent: ch === ' ' ? '\u00a0' : ch })),
      )
      b.append(nameEl)
      const ask = c.fibers.filter(f => f.state === 'ask').length
      if (ask > 0) {
        const askMark = document.createElement('span')
        askMark.className = 'cl-count ask'
        askMark.textContent = `◆${ask}`
        const counts = document.createElement('span')
        counts.className = 'cl-counts'
        counts.setAttribute('aria-hidden', 'true')
        counts.append(askMark)
        b.append(counts)
      }
      const statParts = [`${formatCount(c.total)} fibers`]
      if (c.cities) statParts.push(`${c.cities} threads`)
      if (ask) statParts.push(`${ask} asking`)
      if (c.shared) statParts.push('Shared')
      b.setAttribute('aria-label', `${c.name}: ${statParts.join(', ')}`)

      const contReg = this.regionById.get(c.id)
      const coreTiles = this.atlas.tiles.filter(t => t.continent === c.id)
      const cx = contReg ? contReg.x : coreTiles.length ? coreTiles.reduce((acc, t) => acc + t.x, 0) / coreTiles.length : c.x
      const cz = contReg ? contReg.z : coreTiles.length ? coreTiles.reduce((acc, t) => acc + t.z, 0) / coreTiles.length : c.z
      const rim = rimOf(coreTiles, { x: cx, z: cz }, c.reach).map(e => ({ ...e, y: this.groundAt(e.x, e.z) + 0.15 }))
      this.addLabel({
        kind: 'continent',
        isIslet,
        el: b,
        nameEl,
        p: { x: cx, y: this.groundAt(cx, cz) + 0.1, z: cz },
        rim,
        maxChildExtent: maxChildByCont.get(c.id) ?? 0,
        continent: c,
        region: contReg,
        sizes: [],
      })
    }

    // Regions at every depth (countries, counties, estates), deepest first then largest first.
    const namedRegions = (this.atlas.regions || [])
      .filter(r => r.depth >= 1 && r.cells > 0)
      .sort((x, y) => y.depth - x.depth || y.extent - x.extent || (x.id < y.id ? -1 : 1))
    for (const r of namedRegions) {
      const c = this.contMap.get(r.continent)
      if (!c) continue
      const b = document.createElement('button')
      b.type = 'button'
      const depthCls = r.depth === 2 ? ' county' : r.depth >= 3 ? ' estate' : ''
      b.className = 'area-label' + depthCls + (c.shared || r.shared ? ' shared' : '')
      const words = r.name.split(/\s+/).filter(Boolean)
      const spreads = r.name.length <= SPREAD_LETTERS
      const wordEls: HTMLSpanElement[] = []
      const children: Node[] = []
      let letterGaps = 0
      for (let wi = 0; wi < words.length; wi++) {
        if (wi > 0) children.push(document.createTextNode(' '))
        const wEl = document.createElement('span')
        wEl.className = 'al-word'
        if (spreads) {
          const chars = [...words[wi]]
          letterGaps += Math.max(0, chars.length - 1)
          wEl.replaceChildren(...chars.map(ch => Object.assign(document.createElement('span'), { textContent: ch })))
        } else wEl.textContent = words[wi]
        wordEls.push(wEl)
        children.push(wEl)
      }
      b.replaceChildren(...children)
      b.setAttribute('aria-label', `${r.name}, ${c.name}: ${formatCount(r.mass)} fibers`)
      const area = c.areas.find(a => a.id === r.id)
      this.addLabel({
        kind: 'area',
        el: b,
        wordEls,
        letterGaps,
        p: { x: r.x, y: this.groundAt(r.x, r.z) + 0.1, z: r.z },
        area,
        region: r,
        continent: c,
        sizes: [],
      })
    }

    for (const n of this.atlas.fibers.filter(f => f.state !== 'closed')) {
      const b = document.createElement('button')
      b.type = 'button'
      const tone = n.state === 'ask' || n.state === 'working' || n.state === 'review' ? n.state : 'resting'
      b.className = 'node-label ' + tone + (n.isOrchestrator ? ' orchestrator' : '')
      const dot = document.createElement('span')
      dot.className = 'nl-dot'
      const txt = document.createElement('span')
      txt.className = 'nl-text'
      txt.textContent = n.name
      b.append(dot, txt)
      const host = n.origin || n.host
      b.setAttribute('aria-label', `${n.name}: ${stateWord(n)}${host ? `, ${host}` : ''}`)
      this.addLabel({
        kind: 'node',
        el: b,
        p: this.roofOf(n),
        node: n,
        continent: this.contMap.get(n.continent),
        sizes: [],
      })
    }

    // Small pooled label set for plain-fiber names at street zoom S (zero DOM bloat farther out).
    for (let i = 0; i < PLAIN_LABEL_POOL; i++) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'node-label plain-fiber'
      b.tabIndex = -1
      b.style.display = 'none'
      const dot = document.createElement('span')
      dot.className = 'nl-dot'
      const txt = document.createElement('span')
      txt.className = 'nl-text'
      b.append(dot, txt)
      const entry: LabelEntry = { kind: 'plain', el: b, p: { x: 0, y: 0, z: 0 }, sizes: [] }
      b.onclick = () => this.selectLabel(entry)
      this.labelsEl.append(b)
      this.plainLabelPool.push({ entry, txt, key: '' })
    }
    this.plainLabelSizes.clear()
  }

  /** Measure labels afresh: their width limits follow the viewport, and their fonts arrive late. */
  private forgetLabelSizes(): void {
    for (const l of this.labelEls) {
      l.sizes = []
      l.nameWidths = undefined
    }
    this.plainLabelSizes.clear()
    this.labelsKey = ''
    this.invalidate()
  }

  /** Labels are drawn, never hit by a pointer; the keyboard can still press one. */
  private addLabel(l: LabelEntry): void {
    l.el.tabIndex = -1
    l.el.style.display = 'none'
    l.el.onclick = () => this.selectLabel(l)
    this.labelsEl.append(l.el)
    this.labelEls.push(l)
  }

  private labelItem(l: LabelEntry): PinSelectionItem | null {
    if (l.kind === 'continent') return this.continentSelection(l.continent?.id)
    if (l.kind === 'area') return this.districtSelection(l.region?.id ?? l.area?.id)
    return (l.kind === 'plain' ? l.plain : null) ?? l.node ?? null
  }

  private selectLabel(l: LabelEntry): void {
    const item = this.labelItem(l)
    if (item) this.select(item, l.kind === 'continent' || l.kind === 'area' ? 'fit' : 'ensure')
  }

  /** Which labels show at this zoom: selection, its ancestors, world-zoom continents, and search hits always; region and fiber names only when `showNames` is on. */
  private labelWanted(
    l: LabelEntry,
    selected: boolean,
    town: ReadonlySet<string>,
    selectedAncestors: ReadonlySet<string> = EMPTY_STRING_SET,
  ): boolean {
    if (selected) return true
    const upp = this.uppAt(l.p)
    const lens = this.lens
    if (l.kind === 'continent') {
      if (l.continent && selectedAncestors.has(l.continent.id)) return true
      if (lens?.type === 'search' && l.continent && lens.contIds.has(l.continent.id)) return true
      const world = this.worldView()
      if (this.upp() > TIER0 || (world !== null && this.view.dist >= world.dist * 0.8)) return true
      if (this.upp() <= NAMES_ALL) return false
      const ext = l.region?.extent ?? (l.continent ? l.continent.reach * 1.6 : 0)
      const across = ext / upp
      const hasCountries = (l.maxChildExtent ?? 0) / upp >= COUNTRY_NAMED
      if (!this.showNames) return hasCountries && across <= this.vp().w * 0.55
      return across <= (hasCountries ? this.vp().w * 0.55 : this.vp().w)
    }
    if (l.kind === 'area') {
      const reg = l.region
      const id = reg?.id ?? l.area?.id ?? ''
      const extent = reg?.extent ?? l.area?.extent ?? 0
      const depth = reg?.depth ?? 1
      const shared = Boolean(l.continent?.shared || reg?.shared || l.area?.shared)
      if (selectedAncestors.has(id)) return true
      if (lens?.type === 'search' && lens.areaIds.has(id) && lens.areaIds.size <= 18) return true
      if (!this.showNames) return false
      if (lens?.type === 'shared' && !shared) return false
      if (depth === 1 && this.countryOfSelection(l)) return true
      if (upp > TIER0) return false
      // A region is named while it spans between COUNTRY_NAMED px and the view's width.
      const across = extent / upp
      return across >= COUNTRY_NAMED && across <= this.vp().w
    }
    const n = l.node
    if (!n) return false
    if (lens?.type === 'search' && lens.cityIds.has(n.id) && lens.cityIds.size <= 18) return true
    if (lens?.type === 'state' && this.matches(n)) return true
    if (!this.showNames) return false
    // A region's threads are what selecting it is for when names are on.
    if (town.has(n.id) && this.matches(n)) return true
    if (!this.matches(n)) return false
    // A thread's name waits for street zoom, a hover or a selection: from farther out the land is named by its regions.
    return upp <= NAMES_ALL
  }

  /** A selected continent names its countries before anything else when names are on. */
  private countryOfSelection(l: LabelEntry): boolean {
    return (
      l.kind === 'area' &&
      (l.region?.depth ?? 1) === 1 &&
      Boolean(this.pinned?.isContinent) &&
      this.pinned!.id === l.continent?.id
    )
  }

  /** Placement order: selection and its ancestors; then urgent threads, continents, and regions sized for the current zoom band. */
  private labelRank(l: LabelEntry, selected: boolean, selectedAncestors: ReadonlySet<string> = EMPTY_STRING_SET): number {
    if (selected) return 0
    const rid = l.kind === 'continent' ? l.continent?.id : l.kind === 'area' ? (l.region?.id ?? l.area?.id) : ''
    if (rid && selectedAncestors.has(rid)) return 0.3
    if (this.showNames && this.countryOfSelection(l)) return 0.5
    if (l.kind === 'continent') return 5
    if (l.kind === 'area') {
      const depth = l.region?.depth ?? 1
      const sizeBonus = Math.min(0.09, (l.region?.extent ?? 0) / 400)
      // At continent/region zoom, major countries claim the budget ahead of small counties; at district/street zoom, deepest regions win.
      if (this.upp() > TIER2) return 6 + (depth - 1) * 0.2 - sizeBonus
      return 6 - Math.min(0.4, (depth - 1) * 0.15) - sizeBonus
    }
    const n = l.node!
    return n.state === 'ask' ? 1 : n.state === 'review' ? 2 : n.state === 'working' ? 3 : n.isOrchestrator ? 4 : 7
  }

  /** Whether screen point `(sx, sy)` at height `y` lies over land. */
  private isOnLand(sx: number, sy: number, y: number, vp: Viewport): boolean {
    if (this.l3ByKey.size === 0 && this.tileMap.size === 0) return true
    const g = placeAt(this.view, vp, { x: sx, y: sy }, y)
    if (!g) return false
    const c3 = unworld(g, RADIUS * 0.5)
    if (this.l3ByKey.has(key(c3))) return true
    const c2 = unworld(g, RADIUS)
    return this.tileMap.has(key(c2))
  }

  /** Whether an area label's span sits over land (at most ~12 px coastal tolerance at each end). */
  private fitsOnLand(rect: Rect, elev: number, vp: Viewport): boolean {
    if (this.l3ByKey.size === 0 && this.tileMap.size === 0) return true
    const cy = (rect.y0 + rect.y1) / 2
    const edge = Math.min(12, (rect.x1 - rect.x0) * 0.18)
    const cx = (rect.x0 + rect.x1) / 2
    return (
      this.isOnLand(cx, cy, elev, vp) &&
      this.isOnLand(rect.x0 + edge, cy, elev, vp) &&
      this.isOnLand(rect.x1 - edge, cy, elev, vp)
    )
  }

  private applyContinentTier(l: LabelEntry, tier: number): void {
    const name = CONTINENT_SIZE_TIERS[tier]
    if (name === '2xl') delete l.el.dataset.size
    else l.el.dataset.size = name
  }

  private measureContinentTier(l: LabelEntry, tier: number, sel: boolean): [number, number] {
    const slot = tier * 2 + (sel ? 1 : 0)
    if (l.sizes[slot]) return l.sizes[slot]!
    this.applyContinentTier(l, tier)
    if (l.nameEl) spreadLetters(l.nameEl, CONTINENT_SPREAD[0])
    l.el.style.display = ''
    const size: [number, number] = [l.el.offsetWidth, l.el.offsetHeight]
    if (l.nameEl) {
      l.nameWidths ??= []
      l.nameWidths[tier] = l.nameEl.offsetWidth
    }
    l.el.style.display = 'none'
    l.sizes[slot] = size
    return size
  }

  private measureAreaVariant(l: LabelEntry, variant: 0 | 1 | 2 | 3, maxWidthPx?: number): [number, number] {
    if (l.sizes[variant]) return l.sizes[variant]!
    const wrapped = variant === 2 || variant === 3
    const compact = variant === 1 || variant === 3
    l.el.classList.toggle('wrapped', wrapped)
    l.el.classList.toggle('compact', compact)
    l.el.style.maxWidth = wrapped && maxWidthPx ? `${maxWidthPx}px` : ''
    if (l.wordEls) spreadAreaWords(l.el, l.wordEls, variant === 0 ? COUNTRY_SPREAD[0] : 0)
    l.el.style.display = ''
    const size: [number, number] = [l.el.offsetWidth, l.el.offsetHeight]
    l.el.style.display = 'none'
    l.sizes[variant] = size
    return size
  }

  private positionLabels(): void {
    const { width, height } = this.viewportSize()
    const vp: Viewport = { w: width, h: height }
    const bounds = this.visibleRect() ?? { x0: 0, y0: 0, x1: 0, y1: 0 }
    const root = this.el.getBoundingClientRect()
    const pad = 10
    const occupied: Rect[] = []
    for (const el of [this.compass.el, this.hud.crumbs, this.searchOpen ? this.searchModal : null, this.hud.menuOpen ? this.hud.menu : null]) {
      const r = el?.getBoundingClientRect()
      if (r && r.width > 0)
        occupied.push({ x0: r.left - root.left, y0: r.top - root.top, x1: r.right - root.left, y1: r.bottom - root.top })
    }
    const pinnedKey = this.pinned ? this.selectionKey(this.pinned) : ''
    const isSelected = (l: LabelEntry): boolean =>
      Boolean(pinnedKey) &&
      ((l.kind === 'continent' && pinnedKey === `continent:${l.continent?.id}`) ||
        (l.kind === 'area' && pinnedKey === `district:${l.region?.id ?? l.area?.id}`) ||
        (l.kind === 'node' && pinnedKey === `thread:${l.node?.uid || l.node?.id}`))
    const selectedAncestors = new Set<string>()
    if (this.pinned && this.atlas && !this.pinned.isContinent) {
      const pinnedRegionId = this.pinned.isTile
        ? this.pinned.id
        : this.pinned.regionId || this.pinned.area || this.pinned.continent
      if (pinnedRegionId) {
        const selfId = this.pinned.id
        const chain = regionChain(this.atlas, pinnedRegionId, this.regionById).filter(r => r.id !== selfId)
        for (const r of chain.slice(-2)) selectedAncestors.add(r.id)
      }
    }
    const pinnedReg = this.pinned?.isTile && this.pinned.id ? this.regionById.get(this.pinned.id) : undefined
    const town = new Set(pinnedReg && this.atlas ? threadsInRegion(this.atlas, pinnedReg).map(c => c.id) : [])
    const offsets: Record<LabelEntry['kind'], ReadonlyArray<[number, number]>> = {
      continent: [
        [0, 0],
        [0, -16],
        [0, 16],
        [-30, -10],
        [30, -10],
        [-30, 10],
        [30, 10],
        [0, -34],
        [0, 34],
        [-60, 0],
        [60, 0],
      ],
      area: [
        [0, 0],
        [0, -18],
        [0, 18],
        [-28, -12],
        [28, -12],
        [-28, 12],
        [28, 12],
        [-44, 0],
        [44, 0],
        [0, -32],
        [0, 32],
      ],
      // A positive dy hangs a thread's label below its roof, its caret pointing up.
      node: [
        [0, -4],
        [0, -22],
        [-32, -12],
        [32, -12],
        [0, -36],
        [-46, -22],
        [46, -22],
        [0, 6],
        [-32, 6],
        [32, 6],
      ],
      plain: [
        [0, -4],
        [0, -18],
        [-24, -10],
        [24, -10],
        [0, 6],
      ],
    }

    const order = this.labelEls
      .map(l => ({ l, sel: isSelected(l) }))
      .map(x => ({
        ...x,
        // The name of a place whose own note is selected is on the note's tag.
        want: this.labelWanted(x.l, x.sel, town, selectedAncestors) && (x.sel || x.l.kind !== 'area' || x.l.region?.id !== this.pinned?.id),
        rank: this.labelRank(x.l, x.sel, selectedAncestors),
      }))
      .map(x => ({ ...x, far: x.want ? this.uppAt(x.l.p) : 0 }))
      // Of two equals, the nearer is named.
      .sort((a, b) => a.rank - b.rank || (a.l.kind === 'node' ? a.far - b.far : 0))
    this.placedLabels = []
    if (!this.visibleRect()) {
      for (const { l } of order) l.el.style.display = 'none'
      this.swarmOverlay.clear()
      return
    }
    const narrow = width < 900
    const continentTierOf = (l: LabelEntry): number => {
      const regExtent = l.region?.extent ?? (l.continent ? l.continent.reach * 1.6 : 0)
      const extPx = regExtent > 0 ? regExtent / this.uppAt(l.p) : 0
      return continentSizeTier(extPx, this.upp(), narrow)
    }
    const slotOf = (l: LabelEntry, sel: boolean, tier = 0): number =>
      l.kind === 'continent' ? tier * 2 + (sel ? 1 : 0) : sel && l.kind === 'node' ? 1 : 0
    // Batch DOM writes before measuring unmeasured labels so layout flushes at most once.
    const toMeasure: Array<{ l: LabelEntry; slot: number; tier?: number }> = []
    for (const { l, sel, want } of order) {
      l.el.classList.toggle('selected', sel)
      l.el.tabIndex = -1
      const tier = l.kind === 'continent' ? continentTierOf(l) : 0
      const slot = slotOf(l, sel, tier)
      if (want && !l.sizes[slot]) {
        if (l.kind === 'area') {
          l.el.classList.remove('wrapped', 'compact')
          l.el.style.maxWidth = ''
          if (l.wordEls) spreadAreaWords(l.el, l.wordEls, COUNTRY_SPREAD[0])
        } else if (l.kind === 'continent') {
          this.applyContinentTier(l, tier)
          if (l.nameEl) spreadLetters(l.nameEl, CONTINENT_SPREAD[0])
        }
        l.el.style.display = ''
        toMeasure.push({ l, slot, tier: l.kind === 'continent' ? tier : undefined })
      } else {
        l.el.style.display = 'none'
      }
    }
    for (const { l, slot, tier } of toMeasure) {
      l.sizes[slot] = [l.el.offsetWidth, l.el.offsetHeight]
      if (tier !== undefined && l.nameEl) {
        l.nameWidths ??= []
        l.nameWidths[tier] = l.nameEl.offsetWidth
      }
    }

    // Pixel budget for non-selected, non-search names when zoomed in.
    const mapArea = Math.max(1, (bounds.x1 - bounds.x0) * (bounds.y1 - bounds.y0))
    const maxNames = Math.max(5, Math.min(12, Math.floor(mapArea / 75_000)))
    const areaBudget = mapArea * 0.045
    let placedBudgetCount = 0
    let placedBudgetArea = 0

    // Pre-project continent centres so coastal area labels can nudge slightly inland toward their landmass.
    const contScreen = new Map<string, Point>()
    for (const l of this.labelEls) {
      if (l.kind !== 'continent' || !l.continent) continue
      const at = tableToScreen(this.view, vp, l.p, l.p.y)
      if (at) contScreen.set(l.continent.id, at)
    }

    const overlaps = (rect: Rect, room: number): boolean =>
      occupied.some(
        r => rect.x0 - room < r.x1 + pad && rect.x1 + room + pad > r.x0 && rect.y0 < r.y1 + pad && rect.y1 + pad > r.y0,
      )

    const insideBounds = (rect: Rect): boolean =>
      rect.x0 >= bounds.x0 + 4 && rect.x1 <= bounds.x1 - 4 && rect.y0 >= bounds.y0 + 4 && rect.y1 <= bounds.y1 - 4

    this.landscape?.aim(this.view, vp)
    const upp = this.upp()
    for (const { l, sel, want, far } of order) {
      if (!want) continue
      const rid = l.kind === 'continent' ? l.continent?.id : l.kind === 'area' ? (l.region?.id ?? l.area?.id) : ''
      const isAncestor = Boolean(rid && selectedAncestors.has(rid))
      const isSearchHit =
        this.lens?.type === 'search' &&
        ((l.kind === 'continent' && Boolean(l.continent && this.lens.contIds.has(l.continent.id))) ||
          (l.kind === 'area' && Boolean(rid && this.lens.areaIds.has(rid))) ||
          (l.kind === 'node' && Boolean(l.node && this.lens.cityIds.has(l.node.id))))
      const isStateHit = this.lens?.type === 'state' && l.kind === 'node' && Boolean(l.node && this.matches(l.node))
      const budgetExempt = sel || isAncestor || isSearchHit || isStateHit || (l.kind === 'continent' && upp > TIER0)
      if (!budgetExempt && placedBudgetCount >= maxNames) {
        l.el.style.display = 'none'
        continue
      }
      const countriesShowing =
        l.kind === 'continent' &&
        Boolean(l.maxChildExtent) &&
        (this.showNames ? sel || (upp <= TIER0 && l.maxChildExtent! / far >= COUNTRY_NAMED) : isAncestor)
      const anchor = countriesShowing && l.rim ? farEdge(l.rim, this.view.turn) : l.p
      const shown = tableToScreen(this.view, vp, anchor, anchor.y)
      if (!shown || (!sel && l.kind !== 'continent' && this.landscape?.hidden(anchor))) {
        l.el.style.display = 'none'
        continue
      }
      const { x: x0, y: y0 } = shown

      if (l.kind === 'area') {
        const [wBase, hBase] = l.sizes[0]!
        if (x0 < bounds.x0 || x0 > bounds.x1 || y0 < bounds.y0 || y0 > bounds.y1 + hBase) {
          l.el.style.display = 'none'
          continue
        }
        const regExtent = l.region?.extent ?? l.area?.extent ?? 0
        const across = regExtent / far
        const canWrap = Boolean(l.wordEls && l.wordEls.length >= 2)
        const wrapMax = canWrap ? Math.min(AREA_WRAP_MOST, Math.max(84, Math.ceil(wBase * 0.58))) : undefined

        // Build candidate offsets, starting with anchor and inland nudges toward the continent's centre.
        const areaOffsets: Array<[number, number]> = [[0, 0]]
        const cc = l.continent ? contScreen.get(l.continent.id) : undefined
        if (cc) {
          const dx = cc.x - x0
          const dy = cc.y - y0
          const d = Math.hypot(dx, dy)
          if (d > 24) {
            const ux = dx / d
            const uy = dy / d
            areaOffsets.push([Math.round(ux * 26), Math.round(uy * 26)], [Math.round(ux * 52), Math.round(uy * 52)])
          }
        }
        for (const off of offsets.area) if (off[0] !== 0 || off[1] !== 0) areaOffsets.push(off)

        // Try variants: normal single-line (when it fits the region's span), wrapped, compact, wrapped+compact.
        const variants: Array<0 | 1 | 2 | 3> =
          wBase <= across * 0.9 ? (canWrap ? [0, 2, 1, 3] : [0, 1]) : canWrap ? [2, 1, 3, 0] : [1, 0]

        const tryPlaceArea = (
          requireLand: boolean,
        ): { rect: Rect; w: number; h: number; variant: 0 | 1 | 2 | 3; spread: number } | null => {
          for (const variant of variants) {
            const [vw, vh] = variant === 0 ? [wBase, hBase] : this.measureAreaVariant(l, variant, wrapMax)
            let w = vw
            const h = vh
            let spread = variant === 0 ? (COUNTRY_SPREAD[0] as number) : 0
            if (variant === 0 && regExtent > 0 && l.letterGaps && l.letterGaps > 0 && vw < across * 0.65) {
              const [lo, hi] = COUNTRY_SPREAD
              spread = Math.min(hi, Math.max(lo, lo + (0.45 * across - vw) / l.letterGaps))
              w += l.letterGaps * (spread - lo)
            }
            if (!budgetExempt && placedBudgetArea + w * h > areaBudget) continue
            const room = variant === 0 ? 2 * COUNTRY_SPREAD[1] : 6
            for (const [ox, dy] of areaOffsets) {
              const x = Math.min(Math.max(x0 + ox, bounds.x0 + 4 + w / 2), bounds.x1 - 4 - w / 2)
              const y = y0 + dy + h / 2
              const rect = { x0: x - w / 2, y0: y - h, x1: x + w / 2, y1: y }
              if (!insideBounds(rect)) continue
              if (overlaps(rect, room)) continue
              if (requireLand && !this.fitsOnLand(rect, l.p.y, vp)) continue
              return { rect, w, h, variant, spread }
            }
          }
          return null
        }

        const hit = tryPlaceArea(true) ?? (sel || isAncestor ? tryPlaceArea(false) : null)
        if (!hit) {
          l.el.style.display = 'none'
          continue
        }
        const room = hit.variant === 0 ? 2 * COUNTRY_SPREAD[1] : 6
        occupied.push({ ...hit.rect, x0: hit.rect.x0 - room, x1: hit.rect.x1 + room })
        this.placedLabels.push({ rect: { x: hit.rect.x0, y: hit.rect.y0, w: hit.w, h: hit.h }, item: l })
        const wrapped = hit.variant === 2 || hit.variant === 3
        const compact = hit.variant === 1 || hit.variant === 3
        l.el.classList.toggle('wrapped', wrapped)
        l.el.classList.toggle('compact', compact)
        l.el.style.maxWidth = wrapped && wrapMax ? `${wrapMax}px` : ''
        if (l.wordEls) spreadAreaWords(l.el, l.wordEls, hit.spread)
        l.el.style.display = ''
        l.el.tabIndex = 0
        l.el.style.left = `${(hit.rect.x0 + hit.rect.x1) / 2}px`
        l.el.style.top = `${hit.rect.y1}px`
        if (!budgetExempt) {
          placedBudgetCount++
          placedBudgetArea += hit.w * hit.h
        }
        continue
      }

      const regExtent = l.region?.extent ?? (l.continent ? l.continent.reach * 1.6 : 0)
      const extPx = regExtent > 0 ? regExtent / far : 0
      let contTier = l.kind === 'continent' ? continentTierOf(l) : 0
      let [w, h] = l.sizes[slotOf(l, sel, contTier)]!
      if (l.kind === 'continent' && upp > TIER0 && extPx > 0) {
        // Keep continent names within their landmass at world zoom.
        while (contTier > 0 && (l.nameWidths?.[contTier] ?? w) > extPx * 1.3) {
          contTier--
          ;[w, h] = this.measureContinentTier(l, contTier, sel)
        }
      }
      const spreadTarget = l.kind === 'continent' ? l.nameEl : undefined
      let spread = CONTINENT_SPREAD[0] as number
      if (spreadTarget && regExtent > 0) {
        // A continent spreads its letters across half its land.
        const gaps = Math.max(0, spreadTarget.childElementCount - 1)
        const [lo, hi] = CONTINENT_SPREAD
        if (gaps > 0) {
          spread = Math.min(hi, Math.max(lo, lo + ((0.5 * regExtent) / far - w) / gaps))
          w += gaps * (spread - lo)
        }
      }
      if (!budgetExempt && placedBudgetArea + w * h > areaBudget) {
        l.el.style.display = 'none'
        continue
      }
      let placed: Rect | null = null
      let at: [number, number] = [0, 0]
      if (x0 < bounds.x0 || x0 > bounds.x1 || y0 < bounds.y0 || y0 > bounds.y1 + h) {
        l.el.style.display = 'none'
        continue
      }
      for (const [ox, dy] of offsets[l.kind]) {
        // A label near the edge slides inside the visible map rather than vanish.
        const x = Math.min(Math.max(x0 + ox, bounds.x0 + 4 + w / 2), bounds.x1 - 4 - w / 2)
        const dx = x - x0
        const y =
          l.kind === 'node' && dy > 0 ? y0 + dy + h : l.kind === 'continent' && !countriesShowing ? y0 + dy + h / 2 : y0 + dy
        const rect = { x0: x - w / 2, y0: y - h, x1: x + w / 2, y1: y }
        if (!insideBounds(rect)) continue
        if (overlaps(rect, 0)) continue
        placed = rect
        at = [dx, dy]
        break
      }
      if (!placed) {
        l.el.style.display = 'none'
        continue
      }
      occupied.push(placed)
      this.placedLabels.push({ rect: { x: placed.x0, y: placed.y0, w, h }, item: l })
      if (l.kind === 'continent') this.applyContinentTier(l, contTier)
      if (spreadTarget) spreadLetters(spreadTarget, spread)
      l.el.style.display = ''
      l.el.tabIndex = 0
      l.el.style.left = `${(placed.x0 + placed.x1) / 2}px`
      l.el.style.top = `${placed.y1}px`
      if (l.kind === 'node') {
        l.el.style.setProperty('--tail-x', `${Math.round(Math.max(11, Math.min(w - 11, w / 2 - at[0])))}px`)
        l.el.classList.toggle('tail-up', at[1] > 0)
      }
      if (!budgetExempt) {
        placedBudgetCount++
        placedBudgetArea += w * h
      }
    }

    // Plain-fiber names in view at street zoom S (when names are on) or for a selected plain fiber, using a fixed DOM pool.
    const pinnedPlain = this.pinned?.isPlainFiber ? this.pinned : null
    const wantStreetPlain = this.showNames && upp <= STREET_UPP && placedBudgetCount < maxNames
    if ((wantStreetPlain || pinnedPlain) && this.atlas && this.plainLabelPool.length > 0) {
      const placedRegions = new Set<string>()
      for (const l of this.labelEls) {
        if (l.kind === 'area' && l.el.style.display !== 'none') {
          const rid = l.region?.id ?? l.area?.id
          if (rid) placedRegions.add(rid)
        }
      }
      const candidates: PlacedPlainFiber[] = []
      if (pinnedPlain) candidates.push(pinnedPlain)
      if (wantStreetPlain) {
        for (const f of this.plainInView(vp, STREET_UPP)) {
          if (pinnedPlain && f.id === pinnedPlain.id) continue
          if (f.isDirectory && placedRegions.has(f.id)) continue
          if (this.lens && !this.matches(f)) continue
          candidates.push(f)
        }
        candidates.sort((a, b) => {
          const sa = pinnedPlain && a.id === pinnedPlain.id ? 1 : 0
          const sb = pinnedPlain && b.id === pinnedPlain.id ? 1 : 0
          if (sa !== sb) return sb - sa
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
          if (a.citers !== b.citers) return b.citers - a.citers
          const oa = a.status === 'closed' ? 0 : 1
          const ob = b.status === 'closed' ? 0 : 1
          return ob - oa || a.name.localeCompare(b.name)
        })
      }
      const batch = candidates.slice(0, this.plainLabelPool.length)
      const measured: Array<{
        slot: { entry: LabelEntry; txt: HTMLSpanElement; key: string }
        f: PlacedPlainFiber
        sizeKey: string
        w: number
        h: number
        needsMeasure: boolean
      }> = []
      for (let i = 0; i < batch.length; i++) {
        const f = batch[i]
        const slot = this.plainLabelPool[i]
        const isSel = Boolean(pinnedPlain && pinnedPlain.id === f.id)
        const sizeKey = `${f.id}|${f.name}|${f.isDirectory ? 1 : 0}|${isSel ? 1 : 0}`
        if (slot.key !== sizeKey) {
          slot.txt.textContent = f.name
          slot.entry.el.classList.toggle('hall', f.isDirectory)
          slot.entry.el.classList.toggle('selected', isSel)
          slot.entry.el.setAttribute('aria-label', `${f.name}: ${f.status}`)
          slot.key = sizeKey
        }
        slot.entry.plain = f
        const cached = this.plainLabelSizes.get(sizeKey)
        if (cached) {
          measured.push({ slot, f, sizeKey, w: cached.w, h: cached.h, needsMeasure: false })
        } else {
          slot.entry.el.style.display = ''
          measured.push({ slot, f, sizeKey, w: 0, h: 0, needsMeasure: true })
        }
      }
      for (let i = batch.length; i < this.plainLabelPool.length; i++) {
        const slot = this.plainLabelPool[i]
        slot.entry.el.style.display = 'none'
        slot.entry.el.tabIndex = -1
        slot.entry.plain = undefined
      }
      for (const m of measured) {
        if (!m.needsMeasure) continue
        m.w = m.slot.entry.el.offsetWidth
        m.h = m.slot.entry.el.offsetHeight
        if (m.w > 0 && m.h > 0) this.plainLabelSizes.set(m.sizeKey, { w: m.w, h: m.h })
      }
      for (const { slot, f, w, h } of measured) {
        const isSel = Boolean(pinnedPlain && pinnedPlain.id === f.id)
        if (!isSel && (placedBudgetCount >= maxNames || placedBudgetArea + w * h > areaBudget)) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        const roof = this.roofOf(f)
        const shown = tableToScreen(this.view, vp, roof, roof.y)
        if (!shown || (!isSel && this.landscape?.hidden(roof))) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        const { x: x0, y: y0 } = shown
        if (x0 < bounds.x0 || x0 > bounds.x1 || y0 < bounds.y0 || y0 > bounds.y1 + h) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        let placed: Rect | null = null
        for (const [ox, dy] of offsets.plain) {
          const x = Math.min(Math.max(x0 + ox, bounds.x0 + 4 + w / 2), bounds.x1 - 4 - w / 2)
          const y = dy > 0 ? y0 + dy + h : y0 + dy
          const rect = { x0: x - w / 2, y0: y - h, x1: x + w / 2, y1: y }
          if (!insideBounds(rect)) continue
          if (overlaps(rect, 0)) continue
          placed = rect
          break
        }
        if (!placed) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        occupied.push(placed)
        this.placedLabels.push({ rect: { x: placed.x0, y: placed.y0, w, h }, item: slot.entry })
        slot.entry.el.style.display = ''
        slot.entry.el.tabIndex = 0
        slot.entry.el.style.left = `${(placed.x0 + placed.x1) / 2}px`
        slot.entry.el.style.top = `${placed.y1}px`
        if (!isSel) {
          placedBudgetCount++
          placedBudgetArea += w * h
        }
      }
    } else {
      for (const slot of this.plainLabelPool) {
        slot.entry.el.style.display = 'none'
        slot.entry.el.tabIndex = -1
        slot.entry.plain = undefined
      }
    }
    occupied.push(...this.beacons().map(({ p: { x, y } }) => ({ x0: x - BEACON_INSET, x1: x + BEACON_INSET, y0: y - BEACON_INSET, y1: y + BEACON_INSET })))
    this.wayMarks.place(this.view, vp, bounds, occupied, at => this.landscape?.hidden(at) ?? false)
    this.positionSwarms(vp, bounds)
  }

  /** Projects active swarm coordinators and positions their orbiting satellite orbs and clickable count pills. */
  private positionSwarms(vp: Viewport, bounds: Rect): void {
    if (!this.atlas) {
      this.swarmOverlay.clear()
      return
    }
    const pinnedKey = this.pinned ? this.selectionKey(this.pinned) : ''
    const clusters: SwarmClusterInput[] = []
    for (const city of this.atlas.fibers) {
      const summary = city.swarm
      if (!summary) continue
      const hasSubWorkers = summary.workers.some(w => !isCoordinatorWorker(w))
      const isActive = hasSubWorkers || summary.worker_count > 0 || summary.working_count > 0 || summary.waiting_count > 0
      if (!isActive) continue
      const selected = pinnedKey === this.selectionKey(city)
      const at = this.standing(city)
      const screen = tableToScreen(this.view, vp, at, at.y)
      if (!screen || (!selected && this.landscape?.hidden(at))) continue
      const upp = (this.upp() * screen.depth) / this.view.dist
      const dimmed = Boolean(this.lens && this.lens.type !== 'tend' && !this.matches(city))
      clusters.push({ city, summary, at, screen, upp, selected, dimmed })
    }
    this.swarmOverlay.update(clusters, vp, bounds)
  }

  /** Selects a swarm coordinator on the map and opens the drawer directly on its Swarm tab. */
  private selectSwarm(city: PlacedCity): void {
    this.select(city, 'ensure', undefined, 'swarm')
    if (this.surface.narrow) this.surface.setDetent('full')
  }

  /** The plain notes on screen whose homes are seen no smaller than at `most` world units per px. */
  private plainInView(vp: Viewport, most: number): PlacedPlainFiber[] {
    // The ground under the screen's corners, and under its foot; past the horizon it is cut short.
    const g = [
      [0, 0],
      [vp.w, 0],
      [0, vp.h],
      [vp.w, vp.h],
    ].map(([x, y]) => screenToTable(this.view, vp, { x, y }))
    const box = this.boxOf(g, 0, 2)!
    const out: PlacedPlainFiber[] = []
    for (let cx = Math.floor(box.minX / WORLD_CHUNK); cx <= Math.floor(box.maxX / WORLD_CHUNK); cx++) {
      for (let cz = Math.floor(box.minZ / WORLD_CHUNK); cz <= Math.floor(box.maxZ / WORLD_CHUNK); cz++) {
        for (const f of this.plainFiberGrid.get(`${cx},${cz}`) ?? []) {
          if (this.near(f, vp, most)) out.push(f)
        }
      }
    }
    return out
  }

  /** Whether its home is on screen, seen no smaller than at `most` world units per px. */
  private near(f: { id: string; x: number; z: number }, vp: Viewport, most: number): boolean {
    const at = this.standing(f)
    const p = tableToScreen(this.view, vp, at, at.y)
    return (
      !!p &&
      p.x > -40 &&
      p.x < vp.w + 40 &&
      p.y > -40 &&
      p.y < vp.h + 60 &&
      (this.upp() * p.depth) / this.view.dist <= most
    )
  }

  private cancelSearchWork(): void {
    if (this.searchPaintRaf !== null) cancelAnimationFrame(this.searchPaintRaf)
    this.searchPaintRaf = null
    clearTimeout(this.searchListTimer)
    this.searchListTimer = undefined
    clearTimeout(this.searchLensTimer)
    this.searchLensTimer = undefined
    this.searchPending = false
  }

  /** Wait for the browser to paint the typed character, then refresh the list and debounce the map lens. */
  private scheduleSearch(index = 0): void {
    if (!this.atlas) return
    this.cancelSearchWork()
    this.searchPending = true
    this.searchPaintRaf = requestAnimationFrame(() => {
      this.searchPaintRaf = null
      this.searchListTimer = window.setTimeout(() => {
        this.searchListTimer = undefined
        if (!this.disposed && this.searchOpen) this.flushSearchList(index)
      }, 0)
    })
  }

  private flushSearchList(index = 0): void {
    if (this.searchPaintRaf !== null) cancelAnimationFrame(this.searchPaintRaf)
    this.searchPaintRaf = null
    clearTimeout(this.searchListTimer)
    this.searchListTimer = undefined
    clearTimeout(this.searchLensTimer)
    this.searchLensTimer = undefined
    this.searchPending = false
    if (!this.atlas) return
    const q = this.searchInput.value.trim()
    const found = this.updateSearchList(q, index)
    this.searchLensTimer = window.setTimeout(() => {
      this.searchLensTimer = undefined
      if (!this.disposed && this.searchOpen) this.applySearchLens(q, found)
    }, SEARCH_LENS_MS)
  }

  private updateSearchList(q: string, index = 0) {
    const found = searchAtlas(this.atlas!, q)
    this.searchResults = found.results
    this.searchIndex = Math.min(index, Math.max(0, found.results.length - 1))
    this.searchCount.textContent = q ? `${found.total} match${found.total === 1 ? '' : 'es'}` : ''
    this.renderSearchResults()
    return found
  }

  private applySearchLens(q: string, found: ReturnType<typeof searchAtlas>): void {
    if (q) {
      const { contIds, areaIds, cityIds, activeContIds } = found
      this.setLens({ type: 'search', value: q, contIds, areaIds, cityIds, activeContIds })
    } else {
      this.setLens(this.locked)
    }
  }

  private renderSearchResults(): void {
    this.searchList.replaceChildren()
    if (!this.searchResults.length) {
      const li = document.createElement('li')
      li.className = 'res-empty'
      li.textContent = 'No thread, fiber, district or continent by that name'
      this.searchList.append(li)
      return
    }
    this.searchResults.forEach((r, idx) => {
      const li = document.createElement('li')
      li.className = idx === this.searchIndex ? 'active' : ''
      li.setAttribute('role', 'option')
      li.setAttribute('aria-selected', String(idx === this.searchIndex))
      const badge = document.createElement('span')
      badge.className = `res-badge ${r.tone}`
      badge.textContent = r.badge
      const text = document.createElement('span')
      text.className = 'res-text'
      const title = document.createElement('span')
      title.className = 'res-title'
      title.textContent = r.title
      const meta = document.createElement('span')
      meta.className = 'res-meta'
      meta.textContent = r.meta
      text.append(title, meta)
      li.append(badge, text)
      li.onmouseenter = () => {
        this.searchIndex = idx
        this.searchList.querySelectorAll('li').forEach((el, i) => el.classList.toggle('active', i === idx))
      }
      li.onclick = () => this.activateSearchResult(r)
      this.searchList.append(li)
    })
    this.searchList.children[this.searchIndex]?.scrollIntoView({ block: 'nearest' })
  }

  private activateSearchResult(r: SearchResult): void {
    this.closeSearch()
    this.goTarget(r.target, 'search')
  }

  private openSearch(initialQuery = ''): void {
    this.untell()
    this.searchOpen = true
    this.searchModal.classList.add('open')
    this.searchModal.setAttribute('aria-hidden', 'false')
    this.hud.setSearchOpen(true)
    this.searchInput.value = initialQuery
    // Focus inside the tap that opened search, so a phone raises its keyboard.
    this.searchInput.focus()
    this.names.all()
    this.flushSearchList()
    this.fitSearchToKeyboard()
  }

  /** Search's results end above a phone's keyboard; the map under them stays where it is. */
  private readonly fitSearchToKeyboard = (): void => {
    const vv = window.visualViewport
    if (!vv || !this.searchOpen) return
    const top = this.searchList.getBoundingClientRect().top
    this.searchModal.style.setProperty('--search-room', `${Math.max(120, Math.round(vv.offsetTop + vv.height - top - 12))}px`)
  }

  private closeSearch(): void {
    this.cancelSearchWork()
    this.searchOpen = false
    this.searchModal.classList.remove('open')
    this.searchModal.setAttribute('aria-hidden', 'true')
    this.hud.setSearchOpen(false)
    this.searchInput.blur()
    this.setLens(this.locked)
  }

  private clearPin(): void {
    this.leaveNow()
    this.workDock.clear()
    this.clearSelected()
    this.invalidate()
    if (this.surface.isOpen) this.surface.close()
    this.surface.header.replaceChildren()
    this.rdBody.replaceChildren()
    this.syncCrumbs()
    this.syncNext()
  }

  private clearSelected(): void {
    this.pinned = null
    this.pinnedPos = null
    this.note = null
    this.citersState = null
    this.citersReqSeq++
    this.drawerTab = 'thread'
    this.disposeSwarmPanel()
    this.landscape?.setLights(this.lights())
    this.updateLineageHighlight()
    this.updateCitersArcs()
    void this.layWays()
  }

  /** The thread page of `fiber` as a link from the map. */
  private fiberLink(fiber: { uid: string; host: string }): string {
    const here = this.opts.base
      ? new URL(`${this.opts.base.replace(/\/+$/, '')}/`, window.location.href).href
      : window.location.href
    return fiberHref(here, fiber, 'map')
  }

  /** The thread page framed in the desktop panel: no bar of its own, its links moving the whole tab. */
  private frameLink(fiber: { uid: string; host: string }): string {
    const url = new URL(this.fiberLink(fiber))
    url.searchParams.delete('from')
    url.searchParams.set('in', this.opts.route.inRex ? 'rex' : 'map')
    return url.href
  }

  private cityFor(key: string): PlacedCity | null {
    return this.atlas?.fibers.find(c => threadKey(c) === key) ?? null
  }

  /** Go where a row, a crumb or a search result points: select a place, thread, or plain fiber on the land. */
  private goTarget(target: Target, how: 'fit' | 'ensure' | 'search' = 'fit', fallbackHref?: string): void {
    if (target.kind === 'now') {
      this.openNow()
      return
    }
    if (target.kind === 'fiber') {
      this.citersState = null
      this.citersReqSeq++
      this.updateCitersArcs()
      const placed = this.plainFiberById.get(target.id)
      if (placed) {
        this.select(placed, how === 'search' ? 'search' : 'ensure')
        if (this.surface.narrow) this.surface.setDetent('full')
        return
      }
      this.openNote(target, how)
      return
    }
    const item =
      target.kind === 'thread'
        ? this.cityFor(target.id)
        : target.kind === 'district'
          ? this.districtSelection(target.id)
          : this.continentSelection(target.id)
    if (item) {
      this.select(item, target.kind === 'thread' && how === 'fit' ? 'ensure' : how)
      return
    }
    if (target.kind === 'thread' && fallbackHref) {
      this.saveView()
      this.opts.navigate(fallbackHref)
    }
  }

  /** Open the citers list subview for a fiber or directory and draw citation arcs on the map. */
  private openCiters(req: CitersRequest): void {
    const seq = ++this.citersReqSeq
    this.citersState = { req, loading: true, data: null, error: null }
    this.renderSelection()
    this.surface.open(this.surface.narrow ? 'full' : 'peek')
    const base = this.opts.base.replace(/\/+$/, '')
    const qs = `id=${encodeURIComponent(req.id)}${req.scope === 'fiber' ? '&scope=fiber' : ''}`
    daemonFetch(`${base}/api/v1/map/citers?${qs}`)
      .then(async resp => {
        if (!resp.ok) throw new Error(await responseError(resp, 'Could not load citing fibers'))
        return (await resp.json()) as CitersResponse
      })
      .then(data => {
        if (this.disposed || seq !== this.citersReqSeq || !this.citersState) return
        this.citersState = { req, loading: false, data, error: null }
        this.renderSelection()
        this.updateCitersArcs()
      })
      .catch((err: unknown) => {
        if (this.disposed || seq !== this.citersReqSeq || !this.citersState) return
        this.citersState = { req, loading: false, data: null, error: daemonErrorMessage(err) }
        this.renderSelection()
      })
  }

  private closeCiters(): void {
    this.citersState = null
    this.citersReqSeq++
    this.updateCitersArcs()
    this.renderSelection()
  }

  /** Marks the country of the selection, or the land a lens finds, by drawing its border. */
  private updateLineageHighlight(): void {
    if (!this.landscape || !this.atlas) return
    const { pinned, lens } = this
    const found = !pinned && (lens?.type === 'shared' || lens?.type === 'search') ? lens : null
    const regionId = !pinned
      ? ''
      : pinned.isContinent
        ? pinned.id
        : pinned.isTile
          ? (pinned.id ?? pinned.continent)
          : pinned.regionId || pinned.area
    const nextKey = `${this.worldGen}:${this.landGen}:${regionId}:${found ? lensKey(found) : ''}`
    if (nextKey === this.lineageRenderedKey) return
    this.lineageRenderedKey = nextKey
    const reg = this.regionById.get(regionId)
    let within: ((m: LandHex) => boolean) | null = null
    if (reg) {
      within = m => {
        const r = m.continent === reg.continent ? this.regionById.get(m.region) : undefined
        return Boolean(r && reg.pre <= r.pre && r.pre <= reg.post)
      }
    } else if (found?.type === 'shared')
      within = m => Boolean(this.contMap.get(m.continent)?.shared || this.regionById.get(m.region)?.shared)
    else if (found?.type === 'search' && (found.areaIds.size || found.contIds.size)) {
      within = m => found.contIds.has(m.continent) || found.areaIds.has(m.area) || found.areaIds.has(m.region)
    }
    const own: LandHex[] = []
    const others: LandHex[] = []
    if (within) for (const m of this.atlas.cells) (within(m) ? own : others).push(m)
    this.landscape.mark(own.length ? own : null, others, RADIUS * 0.5)
  }

  /** Draw a current from each citing fiber to the selected one while the citers list is open. */
  private updateCitersArcs(): void {
    if (!this.landscape) return
    const citers = this.citersState?.data?.citers ?? []
    const dst = this.pinPlace()
    if (!citers.length || !this.atlas || !dst) {
      this.landscape.setCurrents([])
      return
    }
    const cityById = new Map(this.atlas.fibers.map(c => [c.id, c]))
    const SEGMENTS = 16
    const currents: Current[] = []
    for (const { id } of citers) {
      const note = cityById.get(id) ?? this.plainFiberById.get(id)
      const reg = this.regionById.get(id)
      const src = note ? this.roofOf(note) : reg ? { x: reg.x, y: this.groundAt(reg.x, reg.z) + 0.3, z: reg.z } : null
      if (!src) continue
      const dist = Math.hypot(dst.x - src.x, dst.z - src.z)
      if (dist < 0.05) continue
      const apex = Math.max(src.y, dst.y) + Math.min(8, 0.8 + dist * 0.14)
      const points = Array.from({ length: SEGMENTS + 1 }, (_, s): [number, number, number] => {
        const t = s / SEGMENTS
        const u = 1 - t
        return [
          src.x + (dst.x - src.x) * t,
          src.z + (dst.z - src.z) * t,
          u * u * (src.y + 0.12) + 2 * u * t * apex + t * t * (dst.y + 0.15),
        ]
      })
      currents.push({ points, weight: 0.7 })
    }
    this.landscape.setCurrents(currents)
  }

  /** Read a plain fiber in the surface, over its district. */
  private openNote(fiber: Extract<Target, { kind: 'fiber' }>, how: 'fit' | 'ensure' | 'search' = 'ensure'): void {
    if (!this.pinned?.isTile || this.pinned.id !== fiber.district) {
      const district = this.districtSelection(fiber.district)
      if (district) this.select(district, how === 'search' ? 'search' : 'ensure')
    }
    this.note = fiber
    this.wantNames()
    this.renderSelection()
    this.surface.open(this.surface.narrow ? 'full' : 'peek')
  }

  /** Whether `host` is a daemon in this fleet's origin table (absent table means unfiltered). */
  private isOnFleet(host: string): boolean {
    const origins = this.bundle?.origins
    return !origins || Object.prototype.hasOwnProperty.call(origins, host)
  }

  /** Leave the map for a thread's page, or show it in Rex. */
  private openThread(city: PlacedCity): void {
    const host = city.origin || city.host
    if (!city.uid || !host) return
    this.saveView()
    const onFleet = this.isOnFleet(host)
    const route = onFleet ? this.opts.route : { ...this.opts.route, inRex: false }
    if (route.inRex) this.showToast(`Opening in Rex · ${city.name}`)
    openFiber(
      { base: this.opts.base, route, navigate: this.opts.navigate, say: text => this.showToast(text) },
      { uid: city.uid, host },
      city.name,
      'map',
    )
  }

  /** Show a thread, a note or a place's own fiber in the Rex of the device in hand; the map stays where it is. */
  private showInRex(fiber: { uid: string; host?: string; name: string }): void {
    this.saveView()
    this.showToast(`Opening in Rex · ${fiber.name}`)
    goInRex({ base: this.opts.base, inRex: this.opts.route.inRex, say: text => this.showToast(text) }, fiber, fiber.name)
  }

  /** Read the text of the thread or place on the surface over it; back returns to it. */
  private read(fiber: Extract<Target, { kind: 'fiber' }>): void {
    this.note = fiber
    this.renderSelection()
    this.surface.open(this.surface.narrow ? 'full' : 'peek')
  }

  /** The device in hand, where it can have Rex on it. */
  private get device(): 'phone' | 'mac' | undefined {
    const { coarse, desktop } = conversationDevice()
    return coarse ? 'phone' : desktop ? 'mac' : undefined
  }

  /** A note's uid, once its name has been read or where the terrain gives it. */
  private noteUid(node: TreeNode): string | undefined {
    return this.names.known.get(node.id)?.uid || (node.hasUid ? node.uid : undefined)
  }

  private readonly uidOf = (id: string): string | undefined => {
    const node = this.tend()?.tree.byId.get(id)
    return node?.isFiber ? this.noteUid(node) ?? id : undefined
  }

  /** What the terrain's tree says about the notes' upkeep, read once for each terrain. */
  private tend(): Tend | null {
    if (!this.bundle) return null
    const rows = this.bundle.tree ?? this.bundle.areas
    if (this.tendRead?.rows !== rows) this.tendRead = { rows, tend: readTend(buildFiberTree(this.bundle)) }
    return this.tendRead.tend
  }

  private readonly untendedAt = (id: string): { section: Section; worthTidying: boolean } | null => {
    const tend = this.tend()
    const node = tend?.tree.byId.get(id)
    const section = tend && node ? untendedSection(tend, id) : null
    return section && { section, worthTidying: worthTidying(tend!.under(node!)) }
  }

  // ── Moving a note ─────────────────────────────────────────────────────────

  /** Pick up the note or thread on the surface; the next place chosen can take it. */
  private pickUp(): void {
    const at = this.pinned
    if (!at || at.isContinent || (at.isTile && !this.note)) return
    const id = this.note?.id ?? at.id!
    const node = this.tend()?.tree.byId.get(id)
    const city = this.note ? null : this.pinnedCity()
    this.moved = null
    this.carried = {
      id,
      uid: city?.uid ?? (node && this.noteUid(node)),
      name: this.note?.name ?? at.name ?? id,
      from: node?.parentId ?? (id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : null),
      host: city ? city.origin || city.host : undefined,
    }
    this.renderCarry()
    this.renderSelection()
    // Its new home is chosen on the map: a full sheet gives it back.
    if (this.surface.narrow) this.surface.setDetent('peek')
  }

  private putDown(): void {
    this.carried = null
    this.moved = null
    this.renderCarry()
    this.renderSelection()
  }

  /** Whether the carried note can be filed under `id`: a fiber that is neither it, inside it, nor its home. */
  private fits(id: string): boolean {
    const c = this.carried
    return Boolean(
      c &&
      id !== c.id &&
      id !== c.from &&
      !id.startsWith(`${c.id}/`) &&
      (this.tend()?.tree.byId.get(id)?.isFiber || this.atlas?.fibers.some(f => f.id === id)),
    )
  }

  private async nest(note: Carried, parent: string | null): Promise<boolean> {
    try {
      await postDaemonJson(
        this.opts.base,
        '/api/v1/felt-nest',
        { fiber_id: note.uid || note.id, ...(note.host ? { origin: note.host } : {}), parent },
        'Not moved',
      )
      return true
    } catch (err) {
      this.showToast(daemonErrorMessage(err))
      return false
    }
  }

  private async dropAt(id: string): Promise<void> {
    const note = this.carried
    if (!note || this.moving || !this.fits(id)) return
    this.moving = true
    this.renderCarry()
    const went = await this.nest(note, id)
    this.moving = false
    if (this.disposed) return
    if (went) {
      this.carried = null
      this.moved = {
        note: { ...note, id: `${id}/${note.id.split('/').at(-1)}` },
        from: note.from,
        to: this.tend()?.tree.byId.get(id)?.name ?? id,
      }
      void this.redrawMoved()
    }
    this.renderCarry()
    this.renderSelection()
    if (this.surface.narrow && this.surface.isOpen) this.surface.setDetent('peek')
  }

  private async putBack(): Promise<void> {
    const move = this.moved
    if (!move || this.moving) return
    this.moving = true
    this.renderCarry()
    const went = await this.nest(move.note, move.from)
    this.moving = false
    if (this.disposed) return
    if (went) {
      this.moved = null
      this.showToast(`${move.note.name} is back where it was`)
      void this.redrawMoved()
    }
    this.renderCarry()
  }

  /** The strip that says what is being carried, or where it went. */
  private renderCarry(): void {
    const button = (label: string, run: () => void): HTMLButtonElement => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'rd-btn'
      b.textContent = label
      b.disabled = this.moving
      b.onclick = run
      return b
    }
    const words = document.createElement('span')
    this.carryEl.hidden = !this.carried && !this.moved
    if (this.carried) {
      const at = this.pinned && !this.moving ? (this.note?.id ?? this.pinned.id) : undefined
      const place = at && at !== this.carried.id ? (this.tend()?.tree.byId.get(at)?.name ?? at) : ''
      words.textContent = this.moving
        ? `Moving ${this.carried.name}…`
        : !place
          ? `Moving ${this.carried.name}. Choose its new home on the map.`
          : at === this.carried.from
            ? `${this.carried.name} lives in ${place} now. Choose another home for it.`
            : this.fits(at!)
              ? `Move ${this.carried.name} into ${place}?`
              : `${place} can’t hold ${this.carried.name}. Choose another home for it.`
      this.carryEl.replaceChildren(
        words,
        button('Cancel', () => this.putDown()),
      )
    } else if (this.moved) {
      words.textContent = `${this.moved.note.name} now lives in ${this.moved.to}. The land catches up in a minute or two.`
      // Only a home with a note of its own, or the top, can be named to put it back.
      const back = this.moved.from === null || this.tend()?.tree.byId.get(this.moved.from)?.isFiber
      this.carryEl.replaceChildren(
        words,
        ...(back ? [button('Put it back', () => void this.putBack())] : []),
        button('Done', () => this.putDown()),
      )
    } else this.carryEl.replaceChildren()
  }

  /** Show, with nothing selected, what needs the human and what is running, or the shape of the notes. */
  private openNow(side: 'now' | 'notes' = 'now', detent: 'peek' | 'full' = 'full'): void {
    if (!this.atlas) return
    this.untell()
    this.clearSelected()
    this.side = side
    this.nowOpen = true
    this.hud.setNowOpen(true)
    this.landscape?.setLights(this.lights())
    this.renderSelection()
    this.surface.open(detent)
    this.syncCrumbs()
    this.syncNext()
    this.invalidate()
  }

  private leaveNow(): void {
    const lit = this.nowOpen
    this.nowOpen = false
    this.hud.setNowOpen(false)
    if (lit) this.landscape?.setLights(this.lights())
  }

  /** Fly to the thread that needs the human after the one selected. */
  private goNextNeed(): void {
    const at = this.pinnedCity()
    const next = nextNeed(this.atlas?.fibers ?? [], at ? threadKey(at) : undefined)
    if (next) this.select(next, 'search')
    else this.showToast(at?.state === 'ask' ? 'Nothing else needs you' : 'Nothing needs you')
  }

  private pinnedCity(): PlacedCity | null {
    return this.pinned && !this.pinned.isTile && !this.pinned.isContinent && !this.pinned.isPlainFiber
      ? (this.pinned as PlacedCity)
      : null
  }

  /** The place on the surface, as somewhere to start work: a region, a continent or a note. */
  private startPlace(): StartPlace | undefined {
    const atlas = this.atlas
    const at = this.pinned
    if (!atlas || !at) return undefined
    const origins = this.bundle?.origins
    if (this.note || at.isPlainFiber) {
      const id = this.note?.id ?? at.id!
      const placed = this.plainFiberById.get(id)
      const region = this.regionById.get(placed?.regionId ?? placed?.area ?? this.note?.district ?? '')
      const name = this.note?.name ?? at.name ?? id
      return {
        name,
        id,
        uid: placed?.uid,
        target: { kind: 'fiber', id, name, district: region?.id ?? placed?.area ?? '' },
        ...homeOf(region ? threadsInRegion(atlas, region) : [], origins),
      }
    }
    if (at.isContinent) {
      const threads = atlas.fibers.filter(c => c.continent === at.id)
      return { name: at.name, id: at.id, target: { kind: 'continent', id: at.id }, ...homeOf(threads, origins) }
    }
    if (!at.isTile || !at.id) return undefined
    const region = this.regionById.get(at.id)
    const area = findDistrict(atlas, at.id)?.area
    const threads = region ? threadsInRegion(atlas, region) : area ? threadsIn(atlas, area) : []
    return {
      name: region?.name ?? area?.name ?? at.id,
      id: at.id,
      uid: region?.uid,
      target: { kind: 'district', id: at.id },
      ...homeOf(threads, origins),
    }
  }

  /**
   * Open the board's form for new work, filled in from what the surface shows:
   * the host and project its threads run on, and for a tidying the words that
   * ask for it. What is started is filed under the place.
   */
  private async startWork(tidy = false): Promise<void> {
    if (this.openingForm) return
    this.openingForm = true
    const place = this.nowOpen ? undefined : this.startPlace()
    const tend = tidy && place ? this.tend() : null
    const node = place && tend?.tree.byId.get(place.id)
    const slow = setTimeout(() => this.showToast('Opening the form…'), 500)
    try {
      const { openCapture } = await import('../forms/mountForms.js')
      if (this.disposed) return
      await openCapture({
        shuttleBase: this.opts.base.replace(/\/+$/, ''),
        start: {
          title: !place ? 'Start something new' : node ? `Tidy ${place.name}` : `Start work at ${place.name}`,
          words: node && tend ? tidyWords(place.name, tend.under(node)) : undefined,
          host: place?.host,
          projectDir: place?.projectDir,
          note: place ? `Filed under ${place.name}` : 'The agent finds where it belongs',
          compose: words => startPrompt(words, place),
        },
        onLaunched: ({ words, host, went }) =>
          this.onStarted(
            {
              name: words.split('\n')[0],
              at: Date.now(),
              host,
              ...(place ? { place: { name: place.name, target: place.target } } : {}),
            },
            went,
          ),
        onResult: message => this.showToast(message),
      })
    } catch {
      this.showToast('Couldn’t load the form; reload the map')
    } finally {
      clearTimeout(slow)
      this.openingForm = false
    }
  }

  /** The dock for what the surface shows: the question and box of the thread `talk` names, or none. */
  private renderDock(talk?: string): void {
    const city = talk ? this.cityFor(talk) : null
    // Beside the map a thread's own page has its message box: only an ask, or what its worker is thinking, is answered above it.
    if (
      city &&
      city.state !== 'closed' &&
      (this.surface.narrow ||
        this.pinned?.isTile ||
        this.pinned?.isContinent ||
        city.state === 'ask' ||
        city.thinking ||
        this.workDock.holds(threadKey(city)) ||
        this.workDock.sent(threadKey(city)))
    )
      this.workDock.thread(city)
    else this.workDock.clear()
  }

  /** The words went: the thread is working until the feed says otherwise. */
  private onAnswered(city: PlacedCity): void {
    if (this.disposed || !this.bundle) return
    this.pollEpoch++
    this.etag = null
    this.patchCity(city, {
      state: 'working',
      live: true,
      status: 'active',
      column: 'in_flight',
      turn: 'none',
      askText: undefined,
      askAt: undefined,
    })
    this.scheduleCompositePoll(false)
  }

  private onStarted(work: StartedWork, went: boolean): void {
    if (this.disposed) return
    this.started = [work, ...this.started]
    const where = work.host ? `Started on ${work.host}.` : 'Started.'
    // A phone's in-app browser lies over Rex until ✓ closes it.
    this.showToast(went ? `${where} Rex shows it — tap ✓` : `${where} It appears here once it is filed.`)
    this.renderSelection()
    // A full sheet covers the map the work was started from.
    if (this.surface.narrow) this.surface.setDetent('peek')
  }

  /** Work asked for from the map that has not shown itself yet. */
  private startedOpen(now: number): StartedWork[] {
    const filed = (s: StartedWork): boolean =>
      Boolean(this.bundle?.cities.some(c => c.createdAt && Date.parse(c.createdAt) >= s.at && (!s.host || c.origin === s.host)))
    this.started = this.started.filter(s => now - s.at < STARTED_KEPT_MS && !filed(s))
    return this.started
  }

  /** Reads the terrain again, seldom, when the feed holds threads the map has no place for. */
  private rechart(unplaced: readonly string[]): void {
    const fresh = unplaced.filter(uid => !this.chartedFor.has(uid))
    if (
      !fresh.length ||
      this.workDock.typing ||
      Date.now() - this.chartedAt < (this.started.length ? RECHART_STARTED_MS : RECHART_MS)
    )
      return
    for (const uid of fresh) this.chartedFor.add(uid)
    void this.refreshTerrain()
  }

  private readVisit(): Visit | null {
    try {
      const v = JSON.parse(localStorage.getItem(VISIT_KEY) || 'null') as Visit | null
      return v && typeof v.at === 'number' && v.states && typeof v.states === 'object' ? v : null
    } catch {
      return null
    }
  }

  /** Remember the threads as they stand, for the next look; only what the live feed said. */
  private keepVisit(): void {
    if (!this.live || !this.bundle) return
    try {
      localStorage.setItem(VISIT_KEY, JSON.stringify(visitOf(this.bundle.cities, Date.now())))
    } catch {
      // Storage refused: the next look has nothing to compare with.
    }
  }

  private readonly selectionHandlers: SelectionHandlers = {
    row: row => {
      if (this.nowOpen) {
        this.goTarget(row.target, 'search', row.href)
        return
      }
      if (row.target.kind === 'thread' && this.surface.narrow && !this.carried) {
        const city = this.cityFor(row.target.id)
        if (city) this.openThread(city)
        else if (row.href) {
          this.saveView()
          this.opts.navigate(row.href)
        }
        return
      }
      this.goTarget(row.target, 'fit', row.href)
    },
    select: target => this.goTarget(target),
    action: action => {
      if (this.citersState && action.kind === 'back') {
        this.closeCiters()
        return
      }
      if (action.kind === 'start' || action.kind === 'tidy') {
        void this.startWork(action.kind === 'tidy')
        return
      }
      if (action.kind === 'carry') {
        this.pickUp()
        return
      }
      if (action.kind === 'drop') {
        const at = this.pinned
        const id = this.note?.id ?? at?.id
        if (id) void this.dropAt(id)
        return
      }
      if (action.kind === 'next') {
        this.goNextNeed()
        return
      }
      if (action.kind === 'rex' && action.fiber) {
        this.showInRex(action.fiber)
        return
      }
      if (action.kind === 'read' && action.target?.kind === 'fiber') {
        this.read(action.target)
        return
      }
      const city = this.pinnedCity()
      if (action.kind === 'back' && action.target) this.goTarget(action.target)
      else if (action.kind === 'open' && city) this.openThread(city)
      else if (city && action.kind === 'temper') void this.runVerdict(city, 'tempered')
      else if (city && action.kind === 'discard') this.pressDiscard(city)
    },
    citers: req => this.openCiters(req),
    tab: id => this.openNow(id === 'notes' ? 'notes' : 'now'),
  }

  /** Draw the selection, the citers list, or the plain fiber read over it, into the sheet or panel. */
  private renderSelection(): void {
    if (this.carried) this.renderCarry()
    this.syncNext()
    if (!this.atlas || !this.homes || (!this.pinned && !this.nowOpen)) return
    this.wantFindings()
    const fiberHref = (f: { uid: string; host: string }) => this.fiberLink(f)
    const selCtx = {
      href: fiberHref,
      inRex: this.opts.route.inRex,
      origins: this.bundle?.origins,
      pending: this.pendingVerdicts,
      armed: this.armedDiscard?.key,
      untended: this.untendedAt,
      device: this.device,
      uidOf: this.uidOf,
      questions: (id: string) => openSection(this.findings?.questions ?? [], id, this.homes!, fiberHref),
      ways: waysSection(this.ways, Date.now(), this.homes, fiberHref),
      ...(this.carried ? { carrying: { name: this.carried.name, fits: (id: string) => this.fits(id) } } : {}),
    }
    if (!this.pinned) {
      const now = Date.now()
      const notes = this.side === 'notes' ? this.tend() : null
      const found = this.newlyFound()
      this.names.want(found.map(f => f.note))
      // A survey of the notes compares every title.
      if (notes) this.names.all()
      const view: SelectionView = {
        ...(notes
          ? notesView(this.atlas, notes, selCtx, isoDayLocal(now))
          : nowView(this.atlas, selCtx, { visit: this.live ? this.visit : null, started: this.startedOpen(now), now, found: foundSection(found, this.homes, now, fiberHref) })),
        tabs: [
          { id: 'now', label: 'Now', active: !notes },
          { id: 'notes', label: 'Notes', active: Boolean(notes) },
        ],
      }
      renderHeader(this.surface.header, view, this.selectionHandlers)
      this.surface.el.dataset.kind = 'now'
      const key = `${this.side}:`
      if (this.renderedKey !== key) this.surface.body.scrollTop = 0
      this.renderedKey = key
      this.renderDock()
      this.swarmPanel?.suspend()
      show(this.rdBody, renderSections(view, this.selectionHandlers, false))
      return
    }
    if (this.citersState) {
      this.workDock.clear()
      this.swarmPanel?.suspend()
      const view = citersView(this.citersState.req, this.citersState.data, this.citersState.error, this.atlas, selCtx)
      renderHeader(this.surface.header, view, this.selectionHandlers)
      this.surface.el.dataset.kind = 'citers'
      const key = `citers:${this.citersState.req.id}:${this.citersState.req.scope ?? ''}`
      if (key !== this.renderedKey) this.surface.body.scrollTop = 0
      this.renderedKey = key
      show(this.rdBody, renderSections(view, this.selectionHandlers, this.surface.narrow))
      return
    }
    const view = this.note
      ? fiberView(this.note, this.atlas, selCtx)
      : selectionView(this.pinned, this.atlas, selCtx)
    if (!view) return
    this.names.want(view.sections.flatMap(s => s.rows.map(row => (row.target?.kind === 'fiber' ? row.target.id : undefined))))
    renderHeader(this.surface.header, view, this.selectionHandlers)
    this.surface.el.dataset.kind = this.note ? 'fiber' : view.tone
    // A new selection reads from its top; a refresh of the same one keeps its place.
    const key = this.note ? `fiber:${this.note.id}` : this.selectionKey(this.pinned)
    if (key !== this.renderedKey) this.surface.body.scrollTop = 0
    this.renderedKey = key
    this.renderDock(view.talk)

    if (this.note) {
      this.swarmPanel?.suspend()
      this.rdBody.replaceChildren(this.noteEl(this.note))
      return
    }
    if (this.pinned.isPlainFiber) {
      this.swarmPanel?.suspend()
      this.rdBody.replaceChildren(this.noteEl({ id: this.pinned.id }))
      return
    }
    const pinnedCity = !this.pinned.isContinent && !this.pinned.isTile ? this.pinned : null
    const hasSwarm = Boolean(pinnedCity && (pinnedCity.swarm || pinnedCity.shuttleSwarm))
    if (!hasSwarm && this.drawerTab === 'swarm') this.drawerTab = 'thread'
    const swarmTabLabel = pinnedCity?.swarm?.worker_count
      ? `Swarm · ${pinnedCity.swarm.worker_count}`
      : 'Swarm'

    const narrow = this.surface.narrow
    if (!view.thread || narrow) {
      if (narrow && hasSwarm && pinnedCity) {
        const tabs = document.createElement('div')
        tabs.className = 'rd-tabs'
        tabs.setAttribute('role', 'tablist')
        for (const [id, label] of [
          ['thread', 'Overview'],
          ['swarm', swarmTabLabel],
        ] as const) {
          const b = document.createElement('button')
          b.type = 'button'
          b.className = 'rd-tab' + (this.drawerTab === id ? ' active' : '')
          b.setAttribute('role', 'tab')
          b.setAttribute('aria-selected', String(this.drawerTab === id))
          b.textContent = label
          b.onclick = () => {
            this.drawerTab = id
            this.renderSelection()
          }
          tabs.append(b)
        }
        this.surface.header.firstElementChild?.append(tabs)
        if (this.drawerTab === 'swarm') {
          this.mountSwarmInDrawer(pinnedCity)
          return
        }
      }
      this.swarmPanel?.suspend()
      if (!this.pinned.isContinent && !this.pinned.isTile && !view.thread) {
        const hostless = this.noteEl({ id: this.pinned.id })
        const sections = renderSections(view, this.selectionHandlers, narrow)
        this.rdBody.replaceChildren(hostless, sections)
      } else {
        show(this.rdBody, renderSections(view, this.selectionHandlers, narrow))
        this.markRow()
      }
      return
    }
    // The desktop panel reads a thread in its own page, with its active swarm and surrounding threads a tab away.
    const thread = view.thread
    const tabs = document.createElement('div')
    tabs.className = 'rd-tabs'
    tabs.setAttribute('role', 'tablist')
    const tabEntries: Array<readonly ['thread' | 'swarm' | 'nearby', string]> = [
      ['thread', 'Thread'],
      ...(hasSwarm ? [['swarm', swarmTabLabel] as const] : []),
      ['nearby', 'Nearby'],
    ]
    for (const [id, label] of tabEntries) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'rd-tab' + (this.drawerTab === id ? ' active' : '')
      b.setAttribute('role', 'tab')
      b.setAttribute('aria-selected', String(this.drawerTab === id))
      b.textContent = label
      b.onclick = () => {
        this.drawerTab = id
        this.renderSelection()
      }
      tabs.append(b)
    }
    this.surface.header.firstElementChild?.append(tabs)
    if (this.drawerTab === 'swarm' && pinnedCity) {
      this.mountSwarmInDrawer(pinnedCity)
      return
    }
    this.swarmPanel?.suspend()
    if (this.drawerTab === 'nearby') {
      show(this.rdBody, renderSections(view, this.selectionHandlers, false))
      return
    }
    const src = this.frameLink(thread)
    const existing = this.rdBody.firstElementChild
    if (existing instanceof HTMLIFrameElement && existing.dataset.threadSrc === src) return
    const iframe = document.createElement('iframe')
    iframe.className = 'rd-preview-frame'
    iframe.title = `Thread: ${view.title}`
    iframe.dataset.threadSrc = src
    iframe.src = src
    this.rdBody.replaceChildren(iframe)
  }

  private mountSwarmInDrawer(city: PlacedCity): void {
    const fiber = city.uid || city.id
    const origin = city.origin || city.host || undefined
    const key = `${origin ?? ''}:${fiber}`
    if (this.swarmPanel && this.swarmPanelKey === key) {
      if (this.swarmPanel.el.parentElement !== this.rdBody) {
        this.rdBody.replaceChildren(this.swarmPanel.el)
      }
      this.swarmPanel.update({ initialSummary: city.swarm })
      this.swarmPanel.resume()
      return
    }
    this.disposeSwarmPanel()
    this.swarmPanelKey = key
    this.swarmPanel = new SwarmPanel({
      base: this.opts.base,
      fiber,
      origin,
      initialSummary: city.swarm,
      surface: 'map',
    })
    this.rdBody.replaceChildren()
    this.swarmPanel.mount(this.rdBody)
  }

  private disposeSwarmPanel(): void {
    this.swarmPanel?.dispose()
    this.swarmPanel = null
    this.swarmPanelKey = null
  }

  /** A fiber's note (outcome + body), read from the daemon serving the map. */
  private noteEl(fiber: { id: string }): HTMLElement {
    if (this.noteBody?.id === fiber.id) return this.noteBody.el
    const el = document.createElement('div')
    el.className = 'rd-pad rd-note'
    const prose = document.createElement('div')
    prose.className = 'rd-note-body'
    prose.textContent = 'Reading…'
    const slug = document.createElement('div')
    slug.className = 'rd-slug'
    slug.textContent = fiber.id
    el.append(prose, slug)
    this.noteBody = { id: fiber.id, el }
    readFiber(this.opts.base.replace(/\/+$/, ''), fiber.id, 'local').then(
      entry => {
        const outcome = entry.fiber.outcome?.trim() || ''
        const body = entry.fiber.body?.trim() || ''
        const parts: string[] = []
        if (outcome) parts.push(`> ${outcome.replace(/\n/g, '\n> ')}`)
        if (body) parts.push(body)
        if (parts.length) prose.innerHTML = renderMarkdown(parts.join('\n\n'))
        else prose.textContent = 'This fiber has no body yet.'
      },
      (error: unknown) => {
        prose.textContent = error instanceof Error ? error.message : String(error)
        if (this.noteBody?.el === el) this.noteBody = null
      },
    )
    return el
  }

  private resolvePinnedItem(
    item: PinSelectionItem,
    worldRebuilt: boolean,
  ): { item: PinSelectionItem; pos: { x: number; y: number; z: number } } | null {
    if (!this.atlas) return null
    if (item.isContinent) {
      const cont = this.atlas.continents.find(c => c.id === item.id)
      if (!cont) return null
      const fresh: ContinentSelection = { ...cont, isContinent: true }
      const y = this.groundAt(cont.x, cont.z)
      return { item: fresh, pos: { x: cont.x, y, z: cont.z } }
    }
    if (item.isPlainFiber) {
      const fresh = this.plainFiberById.get(item.id)
      if (!fresh) return null
      return { item: fresh, pos: this.standing(fresh) }
    }
    if (item.isTile) {
      const cont = this.contMap.get(item.continent)
      if (item.id) {
        const fresh = this.districtSelection(item.id)
        if (!fresh) return null
        const px = (worldRebuilt ? fresh.x : (this.pinnedPos?.x ?? fresh.x)) ?? 0
        const pz = (worldRebuilt ? fresh.z : (this.pinnedPos?.z ?? fresh.z)) ?? 0
        const py = this.groundAt(px, pz)
        return { item: fresh, pos: { x: px, y: py, z: pz } }
      }
      if (!cont) return null
      const fresh: TileOwner = {
        ...item,
        continentName: cont.name,
        shared: Boolean(cont.shared),
      }
      const px = worldRebuilt ? cont.x : (this.pinnedPos?.x ?? cont.x)
      const pz = worldRebuilt ? cont.z : (this.pinnedPos?.z ?? cont.z)
      const py = this.groundAt(px, pz)
      return { item: fresh, pos: { x: px, y: py, z: pz } }
    }
    const city = item as PlacedCity
    const fresh =
      (city.uid ? this.atlas.fibers.find(f => f.uid === city.uid) : undefined) ?? this.atlas.fibers.find(f => f.id === city.id)
    if (!fresh) return null
    return { item: fresh, pos: this.standing(fresh) }
  }

  private refreshPinnedSelection(worldRebuilt: boolean): void {
    if (!this.pinned) return
    const resolved = this.resolvePinnedItem(this.pinned, worldRebuilt)
    if (!resolved) {
      this.clearPin()
      return
    }
    this.pinned = resolved.item
    this.pinnedPos = resolved.pos
    this.updateLineageHighlight()
    if (worldRebuilt) {
      this.noteBody = null
      if (this.citersState) {
        this.openCiters(this.citersState.req)
        return
      }
    }
    this.updateCitersArcs()
    this.renderSelection()
    void this.layWays()
  }

  private pinSelection(
    item: PinSelectionItem | null,
    worldPos: { x?: number; y?: number; z?: number } | null = null,
    tab: 'thread' | 'nearby' | 'swarm' = 'thread',
  ): void {
    if (!item) {
      this.clearPin()
      return
    }
    this.leaveNow()
    this.pinned = item
    this.note = null
    this.citersState = null
    this.citersReqSeq++
    this.drawerTab = tab
    const home = item.isContinent || item.isTile ? null : this.standing(item)
    const px = worldPos?.x ?? home?.x ?? item.x ?? 0
    const pz = worldPos?.z ?? home?.z ?? item.z ?? 0
    this.pinnedPos = { x: px, y: worldPos?.y ?? home?.y ?? this.groundAt(px, pz), z: pz }
    this.landscape?.setLights(this.lights())
    this.updateLineageHighlight()
    this.updateCitersArcs()
    this.invalidate()

    this.wantNames()
    this.renderSelection()
    this.surface.open(this.surface.isOpen && this.surface.detent !== 'full' ? this.surface.detent : 'peek')
    this.syncCrumbs()
    void this.layWays()
  }

  /** Discard asks twice: the first press arms it for a moment, the second discards. */
  private pressDiscard(city: PlacedCity): void {
    const key = threadKey(city)
    const armed = this.armedDiscard?.key === key
    clearTimeout(this.armedDiscard?.timer)
    this.armedDiscard = null
    if (armed) {
      void this.runVerdict(city, 'composted')
      return
    }
    const timer = window.setTimeout(() => {
      this.armedDiscard = null
      if (!this.disposed) this.renderSelection()
    }, DISCARD_ARMED_MS)
    this.armedDiscard = { key, timer }
    this.renderSelection()
  }

  /** Temper or discard a thread in review from the surface, one verdict at a time. */
  private async runVerdict(city: PlacedCity, target: 'tempered' | 'composted'): Promise<void> {
    const key = threadKey(city)
    if (this.pendingVerdicts.has(key)) return
    this.pendingVerdicts.set(key, target)
    this.renderSelection()
    try {
      await this.verdictCity(city, target, city.origin || city.host || '')
    } finally {
      this.pendingVerdicts.delete(key)
      if (!this.disposed) this.renderSelection()
    }
  }

  /** Changes one thread in the bundle at once, ahead of the feed, and redraws. */
  private patchCity(city: PlacedCity, patch: Partial<CityInput>): void {
    if (!this.bundle) return
    this.bundle = {
      ...this.bundle,
      cities: this.bundle.cities.map(c => ((city.uid && c.uid === city.uid) || c.id === city.id ? { ...c, ...patch } : c)),
    }
    this.assemble()
  }

  private async verdictCity(city: PlacedCity, target: 'tempered' | 'composted', host: string): Promise<boolean> {
    const fiberId = city.uid || city.id
    const verb = target === 'tempered' ? 'Temper' : 'Discard'
    const done = target === 'tempered' ? 'Tempered' : 'Discarded'
    try {
      await postDaemonJson(
        this.opts.base.replace(/\/+$/, ''),
        '/api/v1/transition',
        { fiber_id: fiberId, target, actor: 'map', ...(host ? { origin: host } : {}) },
        `${verb} failed`,
      )
      if (this.disposed || !this.bundle) return true
      const isTempered = target === 'tempered'
      this.pollEpoch++
      this.etag = null
      this.pendingVerdicts.delete(fiberId)
      this.patchCity(city, {
        state: 'closed',
        status: 'closed',
        column: isTempered ? 'tempered' : 'discarded',
        turn: 'none',
        tempered: isTempered,
      })
      const frame = this.rdBody.firstElementChild
      if (frame instanceof HTMLIFrameElement) frame.src = frame.dataset.threadSrc ?? frame.src
      this.showToast(`${done} · ${city.name}`)
      return true
    } catch (err) {
      this.showToast(`${verb} failed · ${daemonErrorMessage(err)}`)
      return false
    }
  }

  private showToast(msg: string, ms = 4200): void {
    if (this.disposed) return
    this.toastEl.textContent = msg
    this.toastEl.style.opacity = '1'
    clearTimeout(this.toastTimer)
    this.toastTimer = window.setTimeout(() => {
      if (!this.disposed) this.toastEl.style.opacity = '0'
    }, ms)
  }

  /** The land under a screen point, or null over sea and sky. */
  private landHitAt(p: Point): { point: Place } | null {
    if (!this.landscape) return null
    this.landscape.aim(this.view, this.vp())
    const point = this.landscape.pick(p)
    return point && this.landscape.dry(point) ? { point } : null
  }

  /** Buildings on screen, for the picker: threads from continent zoom in, plus plain notes at street zoom (a mouse finds them from district zoom). */
  private cityPoints(kind: PointerKind): CityPoint<PlacedCity | PlacedPlainFiber>[] {
    if (!this.atlas) return []
    const vp = this.vp()
    const out: CityPoint<PlacedCity | PlacedPlainFiber>[] = []
    const add = (item: PlacedCity | PlacedPlainFiber): void => {
      const at = this.standing(item)
      const p = tableToScreen(this.view, vp, at, (at.y + at.top) / 2)
      if (p) out.push({ p: { x: p.x, y: p.y }, r: (at.r * this.view.dist) / (this.upp() * p.depth), item })
    }
    this.atlas.fibers.forEach(add)
    const most = kind === 'mouse' ? TIER2 : STREET_UPP
    if (this.upp() <= most) this.plainInView(vp, most).forEach(add)
    return out
  }

  /** What a press or hover at `p` lands on: a label, a building (thread or plain fiber), the region under it via `regionAt`, or the sea. */
  private pickTarget(
    p: Point,
    kind: PointerKind,
  ): Picked | null {
    const way = this.wayMarks.at(p, kind !== 'mouse')
    if (way >= 0) return { way }
    const tier = tierOf(this.upp())
    const picked = pickAt<LabelEntry | PlacedCity | PlacedPlainFiber>(p, kind, this.placedLabels, this.cityPoints(kind), tier)
    if (picked && 'kind' in picked && 'el' in picked) return { label: picked }
    if (picked) return { item: picked as PlacedCity | PlacedPlainFiber, how: 'ensure' }
    const hit = this.landHitAt(p)
    if (!hit) return null
    const at = { x: hit.point.x, y: hit.point.y, z: hit.point.z }
    const minWorldSize = tier === 0 ? Number.POSITIVE_INFINITY : 44 * this.upp()
    const reg = regionAt(at.x, at.z, minWorldSize, this.regionLookup())
    if (!reg) return null
    const item = reg.depth === 0 ? this.continentSelection(reg.id) : this.districtSelection(reg.id)
    return item ? { item, how: 'ensure', at } : null
  }

  /** A tap on the map: a label, a town, the land under it, or the sea. */
  private onTap(p: Point, kind: PointerKind): void {
    const dismiss = this.hud.menuOpen || this.searchOpen || (this.surface.narrow && this.surface.detent === 'full')
    if (dismiss) {
      // A tap that only put something away is no first half of a double-tap.
      this.gesture = { ...this.gesture, lastTap: null }
      if (this.hud.menuOpen) this.hud.setMenu(false)
      else if (this.searchOpen) this.closeSearch()
      else this.surface.setDetent('peek')
      return
    }
    const target = this.pickTarget(p, kind)
    if (!target) this.clearPin()
    else if ('way' in target) this.wayMarks.mark(target.way).go()
    else if ('label' in target) this.selectLabel(target.label)
    else this.select(target.item, target.how, target.at)
  }

  private pickedKey(target: Picked | null): string {
    if (!target) return ''
    if ('way' in target) return `way:${target.way}`
    if ('label' in target) {
      const item = this.labelItem(target.label)
      return item ? `label:${this.selectionKey(item)}` : ''
    }
    return `item:${this.selectionKey(target.item)}`
  }

  /** A mouse at rest tells what a click there would select. */
  private onHover(p: Point): void {
    if (!this.landscape) return
    const target = this.pickTarget(p, 'mouse')
    this.landscape.canvas.style.cursor = target ? 'pointer' : 'grab'
    const key = this.pickedKey(target)
    if (!key) {
      this.untell()
      return
    }
    if (key === this.hoverKey && (this.card.open || this.pointed >= 0)) return
    if (key !== this.hoverKey) this.untell()
    clearTimeout(this.hoverTimer)
    this.hoverKey = key
    this.hoverTimer = window.setTimeout(() => {
      this.hoverTimer = undefined
      if (this.disposed || this.searchOpen || this.hud.menuOpen || busy(this.gesture)) return
      const latest = this.pickTarget(p, 'mouse')
      if (this.pickedKey(latest) !== key) return
      this.tell(latest, p)
    }, HOVER_DELAY_MS)
  }

  /** A finger held still names what a tap there would select. */
  private onHold(p: Point): void {
    const target = this.pickTarget(p, 'touch')
    this.asked = target && { target, p }
    this.tell(target, p, true)
    const item = target && ('label' in target ? this.labelItem(target.label) : 'item' in target ? target.item : null)
    if (item && this.coarse) this.names.want([item.id])
  }

  /** What stands at `p`, told in full in place of its label, else beside a mouse or above a finger there; null puts it away. */
  private tell(target: Picked | null, p: Point, finger = false): void {
    const way = !target ? -1 : 'way' in target ? target.way : 'label' in target ? this.wayTo(target.label) : -1
    if (way >= 0) {
      this.tellWay(way, finger ? p : null)
      return
    }
    this.pointAt(-1)
    const item = target && ('label' in target ? this.labelItem(target.label) : 'item' in target ? target.item : null)
    const bounds = this.visibleRect()
    if (!target || !item || !bounds) {
      this.card.hide()
      return
    }
    const land = item.isContinent || item.isTile
    const placed = 'label' in target ? this.placedLabels.find(l => l.item === target.label) : land ? undefined : this.placedLabels.find(l => (l.item.plain ?? l.item.node)?.id === item.id)
    // A country's name that stands whole says enough under a mouse; a finger covers it.
    if ('label' in target && land && !finger) {
      this.card.hide()
      return
    }
    const told = this.words(item)
    if (placed) this.card.over(rectOf(placed.rect), bounds, told, placed.item.el, finger ? p : null)
    else this.card.beside(p, bounds, told, finger)
  }

  /** An item's name, the places it lies in and what it is. */
  private words(item: PinSelectionItem): Told {
    const places = (id: string | undefined): string[] => (this.atlas && id ? regionChain(this.atlas, id).map(r => r.name) : [])
    if (item.isContinent) return { name: item.name, places: [], about: [`${formatCount(item.total)} fibers`, item.cities ? `${item.cities} threads` : ''].filter(Boolean).join(' · ') }
    if (item.isTile) return { name: item.areaName, places: item.id ? places(item.id).slice(0, -1) : [item.continentName], about: `${formatCount(item.mass || 0)} fibers` }
    const around = item.regionId || item.area || item.continent
    // A place's own note goes by the place's name, which is told once.
    const lies = places(around).slice(0, around === item.id ? -1 : undefined)
    const about = item.isPlainFiber
      ? [item.isDirectory ? 'hall' : item.status, item.citers ? `${item.citers} cited` : '']
      : [stateWord(item), item.origin || item.host]
    return { name: item.name, places: lies, about: about.filter(Boolean).join(' · '), thinking: item.isPlainFiber ? null : thinkingNote(item, Date.now()) }
  }

  /** The middle of the open map. */
  private middle(): Point {
    const vp = this.vp()
    const r = this.visibleRect() ?? { x0: 0, y0: 0, x1: vp.w, y1: vp.h }
    return { x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 }
  }

  /** Feed one event to the gesture reducer and act on what it says. */
  private dispatch(e: GestureEvent): void {
    if ((e.type === 'down' || e.type === 'orbit') && !busy(this.gesture)) this.held = this.landHitAt(e.p)?.point.y ?? this.view.y
    else if (e.type === 'wheel') this.held = undefined
    const moves = tableMoves(this.vp(), this.framing().scene.limits, this.held)
    const r = step(this.gesture, e, { view: this.view, moves })
    if (r.state.mode === 'zooming' && this.gesture.mode !== 'zooming') this.undoTap()
    const letGo = busy(this.gesture) && !busy(r.state)
    this.gesture = r.state
    if (busy(r.state)) this.invalidate()
    if (r.view !== this.view) this.setView(r.view)
    if (letGo) this.fly(squared(this.view))
    if (this.asked && r.state.mode !== 'pressed') {
      this.asked = null
      this.untell()
    }
    for (const fx of r.effects) {
      if (fx.type === 'tap') {
        this.beforeTap = fx.kind === 'mouse' ? null : this.pinned ? this.selectionKey(this.pinned) : ''
        this.onTap(fx.p, fx.kind)
      } else if (fx.type === 'doubleTap') {
        this.undoTap()
        this.fly(doubleTapView(this.view, moves, fx.p))
      } else if (fx.type === 'pairTap') this.fly(pairTapView(this.view, moves, fx.p))
      else if (fx.type === 'hold') this.onHold(fx.p)
      else this.onHover(fx.p)
    }
  }

  /** A finger's first tap turned out to begin a zoom: the selection goes back to what it was. */
  private undoTap(): void {
    const was = this.beforeTap
    this.beforeTap = null
    if (was === null || was === (this.pinned ? this.selectionKey(this.pinned) : '')) return
    const item = was ? this.itemForKey(was) : null
    if (item) this.select(item, 'restore')
    else this.clearPin()
  }

  private canvasPoint(e: MouseEvent): Point {
    const r = this.landscape!.canvas.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  /** The canvas is the map's only hit target: labels are drawn over it, never hit. */
  private bindCanvas(): void {
    const canvas = this.landscape?.canvas
    if (!canvas || canvas.dataset.bound) return
    canvas.dataset.bound = '1'
    const kind = (e: PointerEvent): PointerKind =>
      e.pointerType === 'mouse' ? 'mouse' : e.pointerType === 'pen' ? 'pen' : 'touch'
    canvas.addEventListener('pointerdown', e => {
      // The other button, or a key held, turns and tilts the map.
      const orbit = e.pointerType === 'mouse' && (e.button === 2 || keyed(e) || e.ctrlKey)
      if (e.pointerType === 'mouse' && e.button !== 0 && !orbit) return
      canvas.setPointerCapture(e.pointerId)
      this.flight = null
      this.untell()
      this.dispatch({ type: 'down', id: e.pointerId, kind: kind(e), p: this.canvasPoint(e), t: e.timeStamp, button: e.button, orbit })
    })
    canvas.addEventListener('contextmenu', e => e.preventDefault())
    canvas.addEventListener('pointermove', e => {
      this.dispatch({ type: 'move', id: e.pointerId, kind: kind(e), p: this.canvasPoint(e), t: e.timeStamp })
    })
    canvas.addEventListener('pointerup', e =>
      this.dispatch({ type: 'up', id: e.pointerId, p: this.canvasPoint(e), t: e.timeStamp }),
    )
    canvas.addEventListener('pointercancel', e => this.dispatch({ type: 'cancel', id: e.pointerId, t: e.timeStamp }))
    canvas.addEventListener('lostpointercapture', e => this.dispatch({ type: 'cancel', id: e.pointerId, t: e.timeStamp }))
    canvas.addEventListener('pointerleave', () => {
      this.untell()
    })
    canvas.addEventListener(
      'wheel',
      e => {
        e.preventDefault()
        this.flight = null
        this.untell()
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.vp().h : 1
        // Safari tells the same pinch both ways.
        if (twisting && e.ctrlKey) return
        if (keyed(e) && !e.ctrlKey) {
          // The page scrolls away from the fingers. A wheel's notch is a long way at once.
          const way = (d: number): number => Math.min(SCROLL_MOST, Math.max(-SCROLL_MOST, -d * unit * SCROLL_SHARE))
          this.dispatch({ type: 'orbit', p: this.canvasPoint(e), dx: way(e.deltaX), dy: way(e.deltaY), t: e.timeStamp })
          return
        }
        this.dispatch({ type: 'wheel', p: this.canvasPoint(e), dy: e.deltaY * unit, ctrl: e.ctrlKey, t: e.timeStamp })
      },
      { passive: false },
    )
    // Safari tells how two fingers on a trackpad spread and twist: they become two fingers on the map. On a touch
    // screen it tells the same of fingers the map already has.
    let twisting: Point | null = null
    const fingers = (type: 'down' | 'move', e: TrackpadEvent): void => {
      const at = twisting!
      const way = (e.rotation * Math.PI) / 180
      const [dx, dy] = [Math.cos(way) * TRACKPAD_PX * e.scale, Math.sin(way) * TRACKPAD_PX * e.scale]
      for (const [id, side] of [[-1, -1], [-2, 1]] as const) {
        this.dispatch({ type, id, kind: 'touch', p: { x: at.x + side * dx, y: at.y + side * dy }, t: e.timeStamp, button: 0 })
      }
    }
    const onTrackpad = (name: string, act: (e: TrackpadEvent) => void): void =>
      canvas.addEventListener(name, e => {
        if (name === 'gesturestart' ? this.gesture.active.length || this.gesture.ignored.length : !twisting) return
        e.preventDefault()
        act(e as TrackpadEvent)
      })
    onTrackpad('gesturestart', e => {
      this.flight = null
      this.untell()
      twisting = this.canvasPoint(e)
      fingers('down', e)
    })
    onTrackpad('gesturechange', e => fingers('move', e))
    onTrackpad('gestureend', e => {
      twisting = null
      for (const id of [-1, -2]) this.dispatch({ type: 'cancel', id, t: e.timeStamp })
    })
    // No compatibility click after a touch: the sheet a tap opens must not take it.
    canvas.addEventListener(
      'touchend',
      e => {
        if (e.cancelable) e.preventDefault()
      },
      { passive: false },
    )
  }

  private readonly onWindowKeydown = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || this.keymapHelp.isOpen) return
    // The form for new work lies over the map and takes the keys; search and the options are the map's own.
    if (!this.searchOpen && !this.hud.menuOpen && blockingDialogOpen()) return
    const active = document.activeElement
    const typing = Boolean(
      active && (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || (active as HTMLElement).isContentEditable),
    )
    if (e.key === 'Escape') {
      if (this.searchOpen) {
        e.preventDefault()
        this.closeSearch()
      } else if (this.hud.menuOpen) {
        e.preventDefault()
        this.hud.setMenu(false)
      } else if (this.carried) {
        e.preventDefault()
        this.putDown()
      } else if (this.pinned || this.nowOpen) {
        e.preventDefault()
        this.clearPin()
      } else if (this.locked) {
        e.preventDefault()
        this.clearLens()
      }
      return
    }
    if (typing || this.searchOpen || e.metaKey || e.ctrlKey || e.altKey) return
    const mid = this.middle()
    const from = this.flight?.to ?? this.view
    const moves = tableMoves(this.vp(), this.framing().scene.limits)
    const arrows: Record<string, Point> = {
      ArrowLeft: { x: 80, y: 0 },
      ArrowRight: { x: -80, y: 0 },
      ArrowUp: { x: 0, y: 80 },
      ArrowDown: { x: 0, y: -80 },
    }
    if (e.key === '/') {
      e.preventDefault()
      this.openSearch('')
    } else if (e.key === 'w' || e.key === 'W') {
      e.preventDefault()
      if (this.nowOpen && this.side === 'now') this.clearPin()
      else this.openNow()
    } else if (e.key === 't' || e.key === 'T') {
      e.preventDefault()
      if (this.nowOpen && this.side === 'notes') this.clearPin()
      else this.openNow('notes')
    } else if (e.key === 'j' || e.key === 'J') {
      e.preventDefault()
      if (this.locked?.type === 'state' && this.isWalkState(this.locked.value)) this.walk(this.locked.value, 1)
      else this.goNextNeed()
    } else if (e.key === 'k' || e.key === 'K') {
      if (this.locked?.type === 'state' && this.isWalkState(this.locked.value)) {
        e.preventDefault()
        this.walk(this.locked.value, -1)
      }
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault()
      this.walk('working')
    } else if (e.key === 's' || e.key === 'S') {
      if (this.pinnedCity()) return
      e.preventDefault()
      void this.startWork()
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault()
      this.setNames(!this.showNames, true)
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault()
      this.fly(moves.zoomAbout(from, mid, 0.5))
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault()
      this.fly(moves.zoomAbout(from, mid, 2))
    } else if (e.key === '0') {
      e.preventDefault()
      this.flyWorld()
    } else if (arrows[e.key]) {
      if (active instanceof Element && active.closest('[role="radiogroup"], [role="toolbar"], [role="dialog"]')) return
      e.preventDefault()
      const d = arrows[e.key]
      if (e.shiftKey) {
        this.fly(nudged(from, -Math.sign(d.x), Math.sign(d.y), moves, mid))
        return
      }
      this.fly(moves.pan(from, mid, { x: mid.x + d.x, y: mid.y + d.y }))
    }
  }

  private readonly onVisibilityChange = (): void => {
    if (this.disposed || !this.bundle) return
    if (document.visibilityState === 'visible') {
      if (this.hiddenAt && Date.now() - this.hiddenAt > VISIT_GAP_MS) this.visit = this.readVisit()
      this.invalidate()
      this.scheduleCompositePoll(true)
      if (this.drawerTab === 'swarm' && this.surface.isOpen) this.swarmPanel?.resume()
    } else {
      this.hiddenAt = Date.now()
      this.keepVisit()
      // A page hidden mid-gesture may never hear its pointers leave.
      this.dispatch({ type: 'cancelAll', t: performance.now() })
      this.flight = null
      this.stopLoop()
      clearTimeout(this.pollTimer)
      this.swarmPanel?.suspend()
    }
  }

  private scheduleCompositePoll(immediate: boolean): void {
    clearTimeout(this.pollTimer)
    if (this.disposed || !this.bundle || document.visibilityState !== 'visible') return
    if (immediate) {
      void this.pollComposite().finally(() => {
        if (!this.disposed && document.visibilityState === 'visible') {
          clearTimeout(this.pollTimer)
          this.pollTimer = window.setTimeout(() => this.scheduleCompositePoll(true), MAP_POLL_MS)
        }
      })
    } else {
      this.pollTimer = window.setTimeout(() => this.scheduleCompositePoll(true), MAP_POLL_MS)
    }
  }

  private async pollComposite(): Promise<void> {
    if (this.disposed || !this.bundle) return
    const epoch = this.pollEpoch
    const headers: Record<string, string> = {}
    if (this.etag) headers['If-None-Match'] = this.etag
    try {
      const base = this.opts.base.replace(/\/+$/, '')
      const resp = await daemonFetch(`${base}${LIVE_FEED}`, { headers })
      if (this.disposed || epoch !== this.pollEpoch || resp.status === 304) return
      if (!resp.ok) return
      const nextEtag = resp.headers.get('ETag')
      const data: unknown = await resp.json()
      if (this.disposed || !this.bundle || epoch !== this.pollEpoch) return

      let merged = mergeCompositeSnapshot(this.bundle.cities, data)
      // A city the live read no longer holds was tempered or discarded: the archive says which, asked once per city.
      const vanished = new Set(merged.vanished)
      for (const id of this.archiveAsked) if (!vanished.has(id)) this.archiveAsked.delete(id)
      const unasked = merged.vanished.filter(id => !this.archiveAsked.has(id))
      if (unasked.length) {
        const archive = await getDaemonJson(`${base}${ARCHIVE_FEED}`).catch(() => null)
        if (this.disposed || !this.bundle || epoch !== this.pollEpoch) return
        if (archive) {
          for (const id of unasked) this.archiveAsked.add(id)
          const archived = mergeCompositeSnapshot(merged.cities, archive)
          merged = {
            ...merged,
            cities: archived.cities,
            changed: merged.changed || archived.changed,
            reread: merged.reread || archived.reread,
          }
        }
      }
      if (nextEtag) this.etag = nextEtag
      const prevOrigins = this.bundle.origins
      const nextOrigins = merged.origins ?? prevOrigins
      const originsChanged =
        nextOrigins !== prevOrigins &&
        (!prevOrigins ||
          !nextOrigins ||
          Object.keys(prevOrigins).length !== Object.keys(nextOrigins).length ||
          Object.keys(nextOrigins).some(k => !Object.prototype.hasOwnProperty.call(prevOrigins, k)))
      this.bundle = {
        ...this.bundle,
        origins: nextOrigins,
        cities: merged.cities,
      }
      this.syncHosts()
      this.live = true
      if (merged.changed) {
        this.assemble()
      } else if (merged.reread) {
        this.restate()
        this.renderSelection()
      } else if (originsChanged || this.nowOpen) {
        this.renderSelection()
      }
      this.rechart(merged.unplaced)
    } catch {
      // Transient poll failure leaves current atlas undisturbed until next tick.
    }
  }

  private stopLoop(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId)
    this.rafId = null
    clearTimeout(this.breathTimer)
    this.lastFrameMs = 0
  }

  /** Asks for a frame: the land, the eye or what lies over the map changed. */
  private invalidate(): void {
    if (this.rafId !== null || this.disposed || !this.atlas || !this.landscape || document.visibilityState !== 'visible') return
    clearTimeout(this.breathTimer)
    this.rafId = requestAnimationFrame(this.tick)
  }

  /** Runs frames while there is something to draw; with nothing, the loop sleeps until `invalidate`. */
  private readonly tick = (now: number): void => {
    this.rafId = null
    if (this.disposed || !this.landscape || document.visibilityState !== 'visible') return
    const wait = this.frame(now)
    if (this.rafId !== null) return
    if (wait === 0) this.invalidate()
    else {
      this.lastFrameMs = 0
      if (wait < Infinity) this.breathTimer = window.setTimeout(() => this.invalidate(), wait)
    }
  }

  /** The finger on the map and the height of the ground it holds, so that the land rises without slipping from under it. */
  private grip(): { p: Point; y: number } | undefined {
    const { active } = this.gesture
    if (!active.length || this.held === undefined) return undefined
    const mid = (k: 'x' | 'y'): number => active.reduce((a, t) => a + t.cur[k], 0) / active.length
    return { p: { x: mid('x'), y: mid('y') }, y: this.held }
  }

  /** Moves the eye on, places the labels and draws. Returns how many ms from now the next frame is wanted, Infinity for none. */
  private frame(now: number): number {
    const dt = this.lastFrameMs > 0 ? Math.min(now - this.lastFrameMs, 50) : 16
    this.lastFrameMs = now
    this.dispatch({ type: 'tick', t: now })
    if (this.flight) {
      const f = this.flight
      const e = ease((now - f.t0) / f.ms)
      this.applyView(e >= 1 ? f.to : f.at(e))
      if (e >= 1) this.flight = null
    } else {
      const next = settle(this.view, this.vp(), this.landscape!.heights, dt, this.grip())
      if (next !== this.view) this.applyView(next)
    }
    const stirring = busy(this.gesture) || this.flight !== null
    const moving = this.view !== this.shownView
    this.shownView = this.view
    if (!stirring && !moving && this.el.dataset.view !== this.settledKey) {
      this.settledKey = this.el.dataset.view ?? ''
      this.onSettle()
    }
    const { width, height } = this.viewportSize()
    const labelsKey = [
      this.el.dataset.view,
      width,
      height,
      this.labelsGen,
      this.showNames,
      lensKey(this.lens),
      this.pinned ? this.selectionKey(this.pinned) : '',
      this.searchOpen,
      this.hud.menuOpen,
      this.el.dataset.sheet,
      this.surface.cover().bottom,
      this.surface.cover().right,
    ].join('|')
    if (labelsKey !== this.labelsKey) {
      this.labelsKey = labelsKey
      this.positionLabels()
      this.dock.setBeacons(this.beacons())
    }
    const wait = this.landscape!.frame(now, this.view, moving)
    return stirring || moving ? 0 : wait
  }
}

/** What Safari alone tells of two fingers on a trackpad. */
interface TrackpadEvent extends MouseEvent {
  /** How far apart they are, to where they began. */
  scale: number
  /** Degrees clockwise since they began. */
  rotation: number
}

/** A key that makes a drag or a scroll turn the map. Which one a hand knows depends on the maps it has used. */
const keyed = (e: MouseEvent): boolean => e.shiftKey || e.altKey

/** Whether the person asked their device for less motion. */
function stillness(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}
