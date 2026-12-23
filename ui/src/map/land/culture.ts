// How the people of each country build. Its notes decide: a country whose notes speak of stars and
// galaxies builds white domes, one that speaks of tests and releases builds in timber. What counts
// is only the words in the names of its own notes, so a country keeps its way of building when the
// map grows or it drifts to another continent. Countries that cite each other share a continent,
// so a continent has a look of its own, and near a border the two ways of building mix.
import type { Dweller } from './plan.js'

/** Ways of building. The shaders know them by number. */
export const CULTURE = {
  /** Steep gables of timber, brick and slate: notes on making and mending. */
  timber: 0,
  /** Painted boards under dark roofs and turf: notes on meeting, asking and presenting. */
  plank: 1,
  /** Warm plaster under low clay tiles: notes on home, travel and money. */
  tile: 2,
  /** White cubes and blue domes: notes on looking at the sky and at pictures. */
  dome: 3,
  /** Stepped houses of red earth: notes on measuring, noise and chance. */
  earth: 4,
  /** Sweeping roofs over white walls and red posts: notes on ideas, models and writing. */
  eaves: 5,
} as const
export type Culture = keyof typeof CULTURE

/** The words that belong to each, in the singular, and how much one counts: some subjects have fewer words. */
const WORDS: Record<Culture, readonly [number, string]> = {
  timber: [
    1.05,
    'code cli test build deploy daemon host worker release session hook plugin api server store cache sync login install python script runtime harness remote port migration schema bug crash smoke tool agent dispatch git ci lint config terminal file board ui',
  ],
  plank: [
    1.6,
    'meeting talk slide deck seminar interview application review call week weekly agenda conference workshop tutorial prep proposal grant job career letter email mail register tracking plan mission event team stage',
  ],
  tile: [
    2.4,
    'home house travel trip flight food tax bill bank card wedding family health doctor gym garden kitchen recipe photo music play feed insurance rent money holiday birthday gift car pet cat dog shopping order companion visa',
  ],
  dome: [
    1,
    'star galaxy galaxies sky survey image imaging mask telescope redshift photoz catalog catalogue photometry photometric shear shape psf lens lensing camera pixel exposure field cluster halo disc disk spectroscopic footprint observation observing map wave weather satellite orbit planet',
  ],
  earth: [
    1,
    'cmb beam foreground polarization detector residual template coupling projection grid noise covariance likelihood bias variance spectrum spectra signal null bin binning window measure measurement error sigma chi mcmc posterior prior fit fitting blind blinded estimator response calibration systematics statistics sample sampling correlation tomography gaussian ell power uncertainty mock',
  ],
  eaves: [
    1.35,
    'model modelling simulation emulator inference method operator analytic derivation theory paper literature essay philosophy question idea argument book reading mind meaning ethics alignment proof concept hypothesis note draft narrative history poem story writing science scientific skill lesson',
  ],
}
const singular = (word: string): string => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word)
const NAMES = Object.keys(CULTURE) as Culture[]
const SAYS = new Map(NAMES.flatMap((c) => WORDS[c][1].split(' ').map((w) => [singular(w), CULTURE[c]] as const)))
/** A country whose notes say less than this builds as its nearest neighbour does. */
const ENOUGH = 4
/** How far a neighbour's way of building reaches over a border, world units. */
const REACH = 3

/** The way of building of every country, by the folder it is made of. */
export function culturesOf(notes: readonly Dweller[]): Map<string, number> {
  const lands = new Map<string, { said: number[]; count: number; x: number; z: number; n: number }>()
  for (const n of notes) {
    let l = lands.get(n.root)
    if (!l) lands.set(n.root, (l = { said: NAMES.map(() => 0), count: 0, x: 0, z: 0, n: 0 }))
    l.x += n.x
    l.z += n.z
    l.n++
    for (const w of new Set(
      n.id
        .slice(n.id.lastIndexOf('/') + 1)
        .toLowerCase()
        .split(/[^a-z]+/)
        .map(singular),
    )) {
      const c = SAYS.get(w)
      if (c === undefined) continue
      l.said[c] += WORDS[NAMES[c]][0]
      l.count++
    }
  }
  const all = [...lands].map(([root, l]) => ({ ...l, root, x: l.x / l.n, z: l.z / l.n })),
    clear = all.filter((l) => l.count >= ENOUGH),
    own = (l: { said: number[] }): number => l.said.indexOf(Math.max(...l.said))
  return new Map(
    all.map((l) => {
      if (l.count >= ENOUGH || !clear.length) return [l.root, l.count ? own(l) : CULTURE.timber]
      return [l.root, own(clear.reduce((a, b) => (Math.hypot(b.x - l.x, b.z - l.z) < Math.hypot(a.x - l.x, a.z - l.z) ? b : a)))]
    }),
  )
}

/** Who lives near a border: gives the way of building that `roll`, from 0 to 1, picks for one house of a country. */
export function borders(notes: readonly Dweller[], cultures: ReadonlyMap<string, number>) {
  const cells = new Map<number, number[]>(),
    key = (x: number, z: number) => (Math.floor(x / REACH) + 4096) * 8192 + Math.floor(z / REACH) + 4096
  for (const n of notes) {
    const k = key(n.x, n.z),
      near = cells.get(k) ?? NAMES.map(() => 0)
    near[cultures.get(n.root)!]++
    cells.set(k, near)
  }
  return (x: number, z: number, own: number, roll: number): number => {
    const near = NAMES.map(() => 0)
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) cells.get(key(x + i * REACH, z + j * REACH))?.forEach((v, c) => (near[c] += v))
    const all = near.reduce((a, b) => a + b, 0)
    // never more than half of a town: it still belongs to its country
    let left = roll * all
    for (let c = 0; c < near.length; c++) {
      if (c === own) continue
      left -= Math.min(near[c], near[own]) * 0.8
      if (left < 0) return c
    }
    return own
  }
}
