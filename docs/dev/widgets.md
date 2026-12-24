# Phone widgets

The Desk, the newest posts and the Fleet Map on a phone's Home Screen are pictures that Shuttle draws and the phone only paints. Everything they show is worked out in `ui/src/widgets/`, by the functions the board runs on, so a widget cannot disagree with the page it stands for.

`vite.widgets.config.ts` builds that folder into `dist/sdk/shuttle-widgets.js`, one ES module that touches no page and runs in Node. Every daemon serves it at `/sdk/shuttle-widgets.js`. It has one export:

```ts
scene({ view, size, at?, zone?, now? }, read): Promise<Scene>
```

`read(path)` answers a `GET` of the daemon's API as parsed JSON. Whoever serves the phone loads the module from its daemon, runs it beside the daemon and passes the scene on. A deploy of the UI therefore changes the widgets at their next refresh, with nothing to install on the phone.

## What a scene is

`scene.ts` is the whole format: plain data that says what to draw, in order (`Op`: shapes, text, light, a picture in cells), and what lies under a finger (`Tap`: `to` another view of the scene or a place to ask for, or `open` a fiber in Rex, as `<uid>@<origin>`). Views that share a ground name it (`over`), so a page of a list costs only its rows. A phone keeps 64 KB, so `scene` holds what it sends to 56,000 bytes: the latest pages are left out first, and a tap that leads to one asks for it (`Ask.at`).

| File | Draws | From |
|---|---|---|
| `desk.ts` | the three folios and their pages | `deskOrder`, `turnOf`, `lastActive` |
| `posts.ts` | the stream across channels, and each busy channel's | `composeChannels`, `composeStream`, `railOrder`, `lineHue`, `ink.ts` |
| `map.ts` | the world, then a land close to, over a key of its threads | `buildWorld`, `carryStates`, `nowView`, `selectionView`, `SIGNS`, `roseParts` |
| `pigments.ts` | nothing: it reads the board's and the map's colors out of `palette.css` and `map.css` | |
| `cells.ts` | nothing: it packs a picture into a palette and a letter a cell, and traces the coast | |

The day's look is the paper board and the lit map, the night's the night chart, by `isNightHour` in the phone's own zone.

## The map without a graphics card

The hub has no GPU, so `map/land/still.ts` paints the raised land on the processor, once a cell, with what a cell can hold of the shaders' ground, sea and light. The pigments are shared with the shaders through `map/land/earth.ts`, and season and daylight come from their own modules. A change to how the shaders weigh those pigments is written in `still.ts` too.

The module keeps the world it built for as long as `read` answers the terrain with the same object, so a caller that keeps an unchanged answer (a 304) pays for a layout once per terrain.

## Opening a thread

`POST /api/v1/go/link` answers a fiber's place in Rex as a `rex://session` link ([API](../reference/api.md)). A widget may open only `https://` addresses, so whoever serves the phone keeps a page that asks for the link and sends the phone on.
