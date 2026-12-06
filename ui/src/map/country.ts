import { hashUid } from './partition.js'
import type { PlacedContinent, PlacedRegion } from './types.js'

/**
 * The seven land-cover families a country (depth-1 directory) can wear.
 * Family carries political-map identity and is hashed purely from the
 * country's uid (`uid || id`), with no per-directory overrides.
 */
export type LandCoverFamily =
  | 'woodland'
  | 'farmland'
  | 'pasture'
  | 'heath'
  | 'wetland'
  | 'steppe'
  | 'orchard'

export const LAND_COVER_FAMILIES: readonly LandCoverFamily[] = [
  'woodland',
  'farmland',
  'pasture',
  'heath',
  'wetland',
  'steppe',
  'orchard',
] as const

/** Numeric family code in GPU textures: 0 = continent seat, 1..7 = the seven families. */
export const FAMILY_INDEX: Readonly<Record<LandCoverFamily, number>> = {
  woodland: 1,
  farmland: 2,
  pasture: 3,
  heath: 4,
  wetland: 5,
  steppe: 6,
  orchard: 7,
}

/** Hill-weather amplitude (world units) by land-cover family; seat defaults to 0.14. */
export const FAMILY_RUGGEDNESS: Readonly<Record<LandCoverFamily, number>> = {
  wetland: 0.05,
  steppe: 0.12,
  farmland: 0.15,
  orchard: 0.16,
  pasture: 0.2,
  woodland: 0.25,
  heath: 0.25,
}

/** Default hill ruggedness on continent seats (depth 0). */
export const SEAT_RUGGEDNESS = 0.14

/** Ruggedness lookup by numeric family code (`0` = seat, `1..7` = families). */
export const RUGGEDNESS_BY_CODE: readonly number[] = [
  SEAT_RUGGEDNESS,
  FAMILY_RUGGEDNESS.woodland,
  FAMILY_RUGGEDNESS.farmland,
  FAMILY_RUGGEDNESS.pasture,
  FAMILY_RUGGEDNESS.heath,
  FAMILY_RUGGEDNESS.wetland,
  FAMILY_RUGGEDNESS.steppe,
  FAMILY_RUGGEDNESS.orchard,
]

/** Numeric family code for wetland countries (used to raise local lake levels). */
export const WETLAND_FAMILY_CODE = FAMILY_INDEX.wetland

/** County-level (depth 2) visual variation hashed purely from the county's uid. */
export interface CountyVariant {
  /** Primary field or orchard row angle in radians `[0, Math.PI)`. */
  readonly fieldOrient: number
  /** Relative parcel/strip scale in `[0.75, 1.35]`. */
  readonly fieldSize: number
  /** Relative canopy / pattern density in `[0.65, 1.35]`. */
  readonly canopyDensity: number
  /** Subtle hue shift in turns within `±6°` (`±6 / 360`). */
  readonly hueShift: number
}

/** Neutral county variant used for depth-0 seats and depth-1 countries without county subdivision. */
export const DEFAULT_COUNTY_VARIANT: CountyVariant = {
  fieldOrient: 0,
  fieldSize: 1,
  canopyDensity: 1,
  hueShift: 0,
}

/**
 * Coarse HSL tints indexed by family code (`0` = continent seat, `1..7` = the seven families),
 * used for world-zoom country legibility and backwards-compatible tint lookups.
 */
export const COUNTRY_TINTS: readonly (readonly [number, number, number])[] = [
  [0, 0, 0], // 0: continent seat
  [-0.018, 0.14, -0.14], // 1: woodland — deeper forest green
  [0.028, 0.08, 0.12], // 2: farmland — warm golden-green cultivated strips
  [0.006, 0.16, 0.08], // 3: pasture — fresh meadow green
  [-0.048, -0.34, -0.06], // 4: heath — muted heather-olive / moor
  [-0.065, -0.1, -0.1], // 5: wetland — cool teal-sedge fen
  [0.045, -0.22, 0.16], // 6: steppe — warm sage / dry grassland
  [-0.008, 0.18, 0.02], // 7: orchard — bright olive-terracotta rows
]

/** Hash a country's uid (`uid || id`) to one of the seven land-cover families. */
export function countryFamily(uid: string): LandCoverFamily {
  const idx = Math.floor(hashUid(`family:${uid}`) * LAND_COVER_FAMILIES.length)
  return LAND_COVER_FAMILIES[Math.min(LAND_COVER_FAMILIES.length - 1, idx)]
}

/** Numeric family code (`1..7`) hashed purely from a country's uid (`uid || id`). */
export function countryFamilyCode(uid: string): number {
  return FAMILY_INDEX[countryFamily(uid)]
}

/** Hill ruggedness (world units) for a family, or the seat default for null/undefined. */
export function familyRuggedness(family: LandCoverFamily | null | undefined): number {
  return family ? FAMILY_RUGGEDNESS[family] : SEAT_RUGGEDNESS
}

/** Ruggedness lookup from a numeric family code (`0..7`). */
export function ruggednessForCode(code: number): number {
  return RUGGEDNESS_BY_CODE[code] ?? SEAT_RUGGEDNESS
}

/** Hash a county's uid (`uid || id`) to its field orientation, size, canopy density, and `±6°` hue shift. */
export function countyVariant(uid: string): CountyVariant {
  return {
    fieldOrient: hashUid(`orient:${uid}`) * Math.PI,
    fieldSize: 0.75 + hashUid(`fsize:${uid}`) * 0.6,
    canopyDensity: 0.65 + hashUid(`canopy:${uid}`) * 0.7,
    hueShift: (hashUid(`hue:${uid}`) * 2 - 1) * (6 / 360),
  }
}

/**
 * Map continuous recency in `[0, 1]` to land wetness in `[0, 1]`.
 * Strictly monotonically increasing and continuous: dormant land (`0`) dries to
 * `0` (dunes, salt pans, stubble, yellow grass, pine scrub) while tended land
 * (`1`) stays lush and wet (`1`).
 */
export function wetnessFromRecency(recency: number): number {
  if (!Number.isFinite(recency) || recency <= 0) return 0
  if (recency >= 1) return 1
  return Math.pow(recency, 0.62)
}

/** Resolved land-cover descriptor for a single region (depth 0..N), inheriting country family & county variant. */
export interface RegionCoverSpec {
  readonly family: LandCoverFamily | null
  readonly familyCode: number
  readonly ruggedness: number
  readonly variant: CountyVariant
  readonly wetness: number
}

/** Resolve land-cover family for every land-owning country (`cells > 0`), hashed purely from uid. */
export function countryFamilies(continents: readonly PlacedContinent[]): Map<string, LandCoverFamily> {
  const out = new Map<string, LandCoverFamily>()
  for (const c of continents) {
    for (const a of c.areas) {
      if (a.cells > 0) out.set(a.id, countryFamily(a.uid || a.id))
    }
  }
  return out
}

/**
 * Resolve land-cover family code (`1..7`, leaving `0` for continent seats) for every
 * land-owning country, hashed purely from its uid (`uid || id`).
 */
export function countryTints(continents: readonly PlacedContinent[]): Map<string, number> {
  const tint = new Map<string, number>()
  for (const c of continents) {
    for (const a of c.areas) {
      if (a.cells > 0) tint.set(a.id, countryFamilyCode(a.uid || a.id))
    }
  }
  return tint
}

/** Resolve family, county variant, ruggedness and wetness for every region in `regions` (inheriting downward). */
export function resolveRegionCovers(regions: readonly PlacedRegion[]): Map<string, RegionCoverSpec> {
  const byId = new Map<string, PlacedRegion>()
  for (const r of regions) byId.set(r.id, r)

  const uidMemo = new Map<string, string>()
  const effectiveUid = (target: PlacedRegion): string => {
    const cached = uidMemo.get(target.id)
    if (cached !== undefined) return cached
    let res = target.uid
    if (!res) {
      let best = ''
      for (let i = 0; i < regions.length; i++) {
        const cand = regions[i]
        if (cand !== target && cand.uid && target.pre <= cand.pre && cand.pre <= target.post) {
          if (!best || cand.uid < best) best = cand.uid
        }
      }
      res = best || target.id
    }
    uidMemo.set(target.id, res)
    return res
  }

  const out = new Map<string, RegionCoverSpec>()
  for (const r of regions) {
    let cur: PlacedRegion | undefined = r
    let country: PlacedRegion | undefined
    let county: PlacedRegion | undefined
    while (cur) {
      if (cur.depth === 2 && !county) county = cur
      if (cur.depth === 1 && !country) country = cur
      cur = cur.parentId ? byId.get(cur.parentId) : undefined
    }
    const countryKey = country ? effectiveUid(country) : ''
    const countyKey = county ? effectiveUid(county) : ''
    const family = country ? countryFamily(countryKey) : null
    const familyCode = family ? FAMILY_INDEX[family] : 0
    const ruggedness = familyRuggedness(family)
    // Depth-1 countries get a deterministic orientation/scale from their own uid (with 0 hue shift);
    // depth-2 counties (and their descendants) override with the county's variant including ±6° hue shift.
    const variant: CountyVariant = county
      ? countyVariant(countyKey)
      : country
        ? {
            fieldOrient: hashUid(`orient:${countryKey}`) * Math.PI,
            fieldSize: 0.85 + hashUid(`fsize:${countryKey}`) * 0.3,
            canopyDensity: 0.85 + hashUid(`canopy:${countryKey}`) * 0.3,
            hueShift: 0,
          }
        : DEFAULT_COUNTY_VARIANT
    out.set(r.id, {
      family,
      familyCode,
      ruggedness,
      variant,
      wetness: wetnessFromRecency(r.recentRatio),
    })
  }
  return out
}
