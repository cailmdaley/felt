# Phone widgets

The Desk, the newest posts and the Fleet Map on a phone's Home Screen and Lock Screen are pictures that Shuttle draws and the phone only paints. Everything they show is worked out in `ui/src/widgets/`, by the functions the board runs on, so a widget cannot disagree with the page it stands for.

`vite.widgets.config.ts` builds that folder into `dist/sdk/shuttle-widgets.js`, one ES module that touches no page and runs in Node. Every daemon serves it at `/sdk/shuttle-widgets.js`. It has one export:

```ts
scene({ view, size, at?, zone?, now? }, read): Promise<Scene>
```

`read(path)` answers a `GET` of the daemon's API as parsed JSON. Whoever serves the phone loads the module from its daemon, runs it beside the daemon and passes the scene on. A deploy of the UI therefore changes the widgets at their next refresh, with nothing to install on the phone.

## What a scene is

`scene.ts` is the whole format, plain data:

- **Every size in one answer.** iOS gives a widget 64 KB to remember for all its sizes together, so a scene holds a `Book` for each size of a phone (`sizes`), whichever size asked. `Ask.at` says where each size in use stands, as JSON (`{"large":"waiting#1","small":""}`); an iPad's wide frame is drawn when it is named there.
- **Views.** A `View` is one place in one size: a part that stands still (`under`), a list that rolls (`roll`), what is drawn last (`over`), and what lies under a finger (`Tap`: `to` another place, or `open` a fiber in Rex, as `<uid>@<origin>`).
- **Parts.** What several views draw alike, such as a post, a page of a list or the land, is a part, kept once in `parts` and drawn with the op `use`, moved and scaled.
- **Rolling lists.** iOS gives a widget no scrolling, only buttons. `rolled` lays a list in pages one under another behind a window: a turn moves the pages by `Roll.step`, and the first rows of the page to come show at the window's foot, which turns the page. The phone draws the page on show and the two beside it, so iOS animates the turn as a scroll. What a list has `after` it stands under its last row and moves with it: where a folio of the Desk ends early, the next one begins there.
- **The Lock Screen.** `lock` says the same in a few words, which iOS sets itself: a count in the circle, a heading over two lines in the rectangle, and one line over the clock.

`scene` holds what it sends to 58,000 bytes. The size that asks opens where it stands and the others at least at home; then the places near those are added while they fit, nearest first (`Leaves.near`), for the sizes in use. A tap that leads to a place left out asks for it (`Ask.at`).

| File | Draws | From |
|---|---|---|
| `desk.ts` | the three folios and their pages | `deskOrder`, `turnOf`, `lastActive` |
| `posts.ts` | the stream across channels, and each busy channel's | `composeChannels`, `composeStream`, `railOrder`, `lineHue`, `ink.ts` |
| `map.ts` | the world, one picture for every size, then a land close to; and a key of its threads | `buildWorld`, `carryStates`, `nowView`, `selectionView`, `SIGNS`, `roseParts` |
| `pigments.ts` | nothing: it reads the board's and the map's colors out of `palette.css` and `map.css` | |
| `cells.ts` | nothing: it packs a picture into a palette and a letter a cell, and traces the coast | |

The day's look is the paper board and the lit map, the night's the night chart, by `isNightHour` in the phone's own zone.

## The map without a graphics card

The hub has no GPU, so `map/land/still.ts` paints the raised land on the processor, once a cell, with what a cell can hold of the shaders' ground, sea and light. The pigments are shared with the shaders through `map/land/earth.ts`, and season and daylight come from their own modules. A change to how the shaders weigh those pigments is written in `still.ts` too.

The module keeps the world it built for as long as `read` answers the terrain with the same object, so a caller that keeps an unchanged answer (a 304) pays for a layout once per terrain. A land it has drawn is kept until the light on it moves, every quarter of an hour.

## Opening a thread

`POST /api/v1/go/link` answers a fiber's place in Rex as a `rex://session` link ([API](../reference/api.md)). A widget may open only `https://` addresses, so whoever serves the phone keeps a page that asks for the link and sends the phone on.
