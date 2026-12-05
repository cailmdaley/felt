// Every size on the Fleet Map that is not the land itself, in world units.
//
// The land sets the scale: an L2 hex is 1.94 across, an L3 cell 0.97, a mountain
// up to about 4 high. Buildings are modelled in their builders' own units and
// drawn at PROP of them, scaled about the point where they meet the ground, so a
// cottage is 0.26 wide and 0.3 to its ridge: a seventh of a hex. Trees, decals
// and markers are sized here directly.

/** A building's drawn size per builder unit. */
export const PROP = 0.27

/** World height per unit of a builder's tree size: a countryside oak (size 0.56–0.92) stands 0.2–0.32, a house's height. */
export const TREE = 0.43

/** A building's footing: it reaches this far past the footprint and this far below the lowest corner. */
export const FOOTING = { margin: 0.04, below: 0.05 }
/** Extra footing step-out (builder units) for terraced foundations on sloped ground. */
export const STEP_OUT = 0.12

/** Ground relief under a footprint (world units) above which the footing is stepped. */
export const STEP_RELIEF = 0.035
/** Ground at least this high above sea, or this steep (rise over run), takes the chalet form. */
export const CHALET_HEIGHT = 0.95
export const CHALET_SLOPE = 0.32
/** A building moves at most this far from where the layout put it, off water and onto ground no steeper than SITE_SLOPE. */
export const SITE_REACH = 0.9
export const SITE_SLOPE = 0.5

/** Footprint half-size of each building form, in builder units. */
export const FOOTPRINT = {
  citadel: 0.67,
  forge: 0.62,
  lighthouse: 0.55,
  pavilion: 0.56,
  temple: 0.65,
  cottage: 0.5,
  chalet: 0.42,
  village: 0.44,
  ruin: 0.4,
  observatory: 0.44,
  homestead: 0.36,
  hall: 0.56,
  field: 0.34,
  stone: 0.24,
} as const

/** The radius of a citadel's stepped footing, at any turn, in world units. */
export const SITE_FOOTING_RADIUS = ((FOOTPRINT.citadel + 2 * STEP_OUT) * PROP + FOOTING.margin) * Math.SQRT2

/** The glow under a working forge or citadel, and under an asking lighthouse (squares). */
export const WORK_HALO = 1.2
export const ASK_HALO = 1.1

/** Beacons: a screen-space mark on asking, review and working threads, so attention is findable from far out. */
export const BEACON = {
  /** Diameter in CSS px. */
  px: 10,
  /** Fully shown at or beyond this zoom (world units per CSS px). */
  upp: 0.05,
  /** Gone once a cottage is this many CSS px wide. */
  fadePx: 16,
}
/** A cottage's drawn width, the yardstick for the beacon fade. */
export const COTTAGE_WIDTH = 0.98 * PROP

/** How much a beacon shows at `upp`: fully at continent zoom and beyond, fading out as a cottage grows to BEACON.fadePx. */
export function beaconAlpha(upp: number): number {
  const gone = COTTAGE_WIDTH / BEACON.fadePx
  const t = Math.min(1, Math.max(0, (upp - gone) / (BEACON.upp - gone)))
  return t * t * (3 - 2 * t)
}

/** Light that follows the camera: the shadow map covers at least this many world units either side. */
export const SHADOW_EXTENT_MIN = 3
