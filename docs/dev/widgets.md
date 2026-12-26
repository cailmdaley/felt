# Phone widgets

The Desk, the newest posts and the Fleet Map on a phone's Home Screen and Lock Screen are pictures that Shuttle draws and the phone only paints. Everything they show is worked out in `ui/src/widgets/`, by the functions the board runs on, so a widget cannot disagree with the page it stands for.

`vite.widgets.config.ts` builds that folder into `dist/sdk/shuttle-widgets.js`, one ES module that touches no page and runs in Node. Every daemon serves it at `/sdk/shuttle-widgets.js`. It has one export:

```ts
scene({ view, size, at?, zone?, now? }, read): Promise<Scene>
```

`read(path)` answers a `GET` of the daemon's API as parsed JSON. Whoever serves the phone loads the module from its daemon, runs it beside the daemon and passes the scene on. A deploy of the UI therefore changes the widgets at their next refresh, with nothing to install on the phone.

## What a scene is

`scene.ts` is the whole format, plain data:

- **Every size in one answer.** iOS gives a widget 64 KB to remember for all its sizes together, so a scene holds a `Book` for each size of a phone (`sizes`), whichever size asked. An iPad's wide frame is drawn when `Ask.at` names it.
- **A picture and its taps.** A `View` is what to draw, in order (`draw`), and what lies under a finger (`taps`). iOS gives a widget no scrolling, so the Desk, Posts and the Map are still: each shows what matters most in the room it has, says in its foot what it left out, and is one tap from the page itself.
- **Every tap leads somewhere.** `open` goes to Rex: to a thread (`<uid>@<origin>`) or to one of Shuttle's own pages (`desk`, `map`, `channels`). A view first lays its threads, and `Sheet.rest` gives every gap between them to its page. iOS keeps 8 points at each edge, and a finger needs 32.
- **Parts.** What several views draw alike, such as a post or the land, is a part, kept once in `parts` and drawn with the op `use`, moved and scaled.
- **Places.** A widget that steps through things names them in `Subject.places`, and the taps `on` and `back` turn to the one beside.
- **The Lock Screen.** `lock` says the same in a few words, which iOS sets itself: a count in the circle, a heading over two lines in the rectangle, and one line over the clock.

`scene` holds what it sends to 58,000 bytes. Every size is drawn where it opens; then each where it stands (`Ask.at`, as JSON where a phone shows more than one: `{"large":"…","small":""}`); then the places beside those, nearest first, while they fit. A tap that leads to a place left out asks for it.

| File | Draws | From |
|---|---|---|
| `desk.ts` | the folios one under another, what waits first, for as long as there is room | `deskOrder`, `turnOf`, `lastActive` |
| `posts.ts` | the newest posts across channels, and how many more wait in each | `composeChannels`, `composeStream`, `lineHue`, `ink.ts` |
| `map.ts` | the world, one picture for every size, and a key of its threads | `buildWorld`, `carryStates`, `nowView`, `SIGNS`, `roseParts` |
| `pigments.ts` | nothing: it reads the board's and the map's colors out of `palette.css` and `map.css` | |
| `cells.ts` | nothing: it packs a picture into a palette and a letter a cell, and traces the coast | |

The day's look is the paper board and the lit map, the night's the night chart, by `isNightHour` in the phone's own zone.

## The map without a graphics card

The hub has no GPU, so `map/land/still.ts` paints the raised land on the processor, once a cell, with what a cell can hold of the shaders' ground, sea and light. The pigments are shared with the shaders through `map/land/earth.ts`, and season and daylight come from their own modules. A change to how the shaders weigh those pigments is written in `still.ts` too.

The module keeps the world it built for as long as `read` answers the terrain with the same object, so a caller that keeps an unchanged answer (a 304) pays for a layout once per terrain. A land it has drawn is kept until the light on it moves, every quarter of an hour.

## Opening a thread or a page

`POST /api/v1/go/link` answers a fiber's place in Rex, or one of Shuttle's own pages there, as a `rex://session` link ([API](../reference/api.md)). A widget may open only `https://` addresses, so whoever serves the phone keeps a page that asks for the link and sends the phone on.
