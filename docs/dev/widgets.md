# Phone widgets

The Desk, the newest posts, the Fleet Map and the latest tapestries on a phone's Home Screen and Lock Screen are pictures that Shuttle draws and the phone only paints. Everything they show is worked out in `ui/src/widgets/`, by the functions the board runs on, so a widget cannot disagree with the page it stands for.

`vite.widgets.config.ts` builds that folder into `dist/sdk/shuttle-widgets.js`, one ES module that touches no page and runs in Node. Every daemon serves it at `/sdk/shuttle-widgets.js`. It has one export:

```ts
scene({ view, size, at?, zone?, now? }, read): Promise<Scene>
```

`read(path)` answers a `GET` of the daemon's API as parsed JSON. Whoever serves the phone loads the module from its daemon, runs it beside the daemon and passes the scene on. A deploy of the UI therefore changes the widgets at their next refresh, with nothing to install on the phone.

## What a scene is

`scene.ts` is the whole format, plain data:

- **Every size in one answer.** iOS gives a widget 64 KB to remember for all its sizes together, so a scene holds a `Book` for each size of a phone (`sizes`), whichever size asked. An iPad's wide frame is drawn when `Ask.at` names it.
- **A picture and its taps.** A `View` is what to draw, in order (`draw`), and what lies under a finger (`taps`). iOS gives a widget no scrolling, so the Desk, Posts and the Map each show what matters most in the room they have and say in their foot what they left out.
- **Every tap leads somewhere.** `on` goes a step further inside the widget and `back` returns: a thread opens there (`thread.ts`), and the map goes closer to a land. `open` goes to Rex: to a thread (`<uid>@<origin>`), to a thread's tapestry (`page:<uid>@<origin>`) or to one of Shuttle's own pages (`desk`, `map`, `channels`). A view first lays its threads, and `Sheet.rest` gives every gap between them to its page. iOS keeps 8 points at each edge, and a finger needs 32.
- **Parts.** What several views draw alike, such as a post or the land, is a part, kept once in `parts` and drawn with the op `use`, moved and scaled.
- **Places.** `on` and `back` name the place they lead to. The first of `Subject.places` is where a widget opens, and one that steps through things, as the tapestries do, lists them all there; `Subject.knows` says which other places it can draw. The pages of Posts after the first go by number, and each folio of the Desk has pages of its own (`review`, `review:1`); the last page leads round to the first. A thread's place is the one it was opened from, `>`, and `<uid>@<origin>`; a land's is its continent's id.
- **The Lock Screen.** `lock` says the same in a few words, which iOS sets itself: a count in the circle, a heading over three lines in the rectangle, and one line over the clock. A tap on the rectangle goes where its `open` says, to what it names; iOS lets the other two open only the Claude app.

`scene` holds what it sends to 58,000 bytes. Every size is drawn where it opens; then each where it stands (`Ask.at`, as JSON where a phone shows more than one: `{"large":"…","small":""}`); then the places their taps lead to, a step at a time, while they fit. A tap that leads to a place left out asks for it.

| File | Draws | From |
|---|---|---|
| `desk.ts` | the folios one under another, what waits first, for as long as there is room | `deskOrder`, `turnOf`, `lastActive` |
| `posts.ts` | the newest posts across channels, and how many more wait in each | `composeChannels`, `composeStream`, `lineHue`, `ink.ts` |
| `map.ts` | the world, one picture for every size, or one land from close to, over a key of its threads | `buildWorld`, `carryStates`, `nowView`, `SIGNS`, `roseParts` |
| `thread.ts` | a thread opened from the Desk, Posts or the Map: what it asks and the last it wrote, under a head that leads back and on to Rex | `turnOf`, the family feed |
| `tapestry.ts` | the first screen of the page that changed last, over a foot that names its thread and steps to the next most recent | the feeds' `report_path`, `GET /file-info`, `GET /drawing` |
| `pigments.ts` | nothing: it reads the board's and the map's colors out of `palette.css` and `map.css` | |
| `cells.ts` | nothing: it packs a picture into a palette and a letter a cell, and traces the coast | |

The day's look is the paper board and the lit map, the night's the night chart, by `isNightHour` in the phone's own zone.

## The map without a graphics card

The hub has no GPU, so `map/land/still.ts` paints the raised land on the processor, once a cell, with what a cell can hold of the shaders' ground, sea and light. The pigments are shared with the shaders through `map/land/earth.ts`, and season and daylight come from their own modules. A change to how the shaders weigh those pigments is written in `still.ts` too.

The module keeps the world it built for as long as `read` answers the terrain with the same object, so a caller that keeps an unchanged answer (a 304) pays for a layout once per terrain. A land it has drawn is kept until the light on it moves, every quarter of an hour.

## A page as a drawing

A widget that uses a connector can load no picture and no page, so a tapestry reaches the phone as drawing operations, and the page makes them itself. `drawPage` (`ui/src/drawn/page.ts`) walks a page that the browser has laid out and tells what it sees: boxes, borders and gradients, each line of words set to the width it has there (`set`), an SVG's shapes as paths, and pictures as cells, as fine as 34,000 letters for the whole page allow. A page says how it looks by day and by night with `prefers-color-scheme`, so there are two drawings.

`GET /api/v1/drawing` answers with both ([API](../reference/api.md)). `Shuttle.PageDrawings` keeps them on disk by the page's address, the time it changed and the drawing code. For a new one, `shuttle draw-page` opens `sdk/drawn.html` in a headless Chrome, which frames the page twice, 390 by 600, in the sandbox the board frames it in; the daemon puts `sdk/drawn-runtime.js` at the head of a page that is asked for so. A host with no Chrome draws nothing, and the widget then shows the thread's name and outcome.

The widget asks when the likeliest ninety pages last changed and steps through the newest twelve. It has only the pages drawn that a finger can soon reach.

`ui/e2e/drawnPage.mjs` paints a drawing of one page that holds everything `drawn/` knows and compares it with the browser's own picture, part by part; `DRAWN_OUT=<folder>` writes both. A page that comes out wrong is a new part of that page first.

## Opening a thread or a page

`POST /api/v1/go/link` answers a fiber's place in Rex, or one of Shuttle's own pages there, as a `rex://session` link ([API](../reference/api.md)). A widget may open only `https://` addresses, so whoever serves the phone keeps a page that asks for the link and sends the phone on. A tapestry has no tab of its own there: the link leads to the Desk's, with the thread's page to `show` over it.
