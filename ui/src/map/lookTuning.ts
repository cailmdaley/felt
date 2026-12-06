// Centralized visual tuning constants for the Fleet Map's terrain cover palette,
// alpine summits, and zoom-aware river rendering. Kept in one pure module (no DOM
// or three.js imports) so look adjustments are easy to inspect and revert.

export type LinearRgb = readonly [number, number, number]

/** Format a linear RGB triplet as a GLSL `vec3(r, g, b)` literal. */
export function glslVec3([r, g, b]: LinearRgb): string {
  return `vec3(${r.toFixed(3)}, ${g.toFixed(3)}, ${b.toFixed(3)})`
}

/** Zoom-aware river ribbon thinning, tributary softening, and chroma attenuation. */
export const RIVER_LOOK = {
  /** UPP span across region-to-continent zoom where rivers narrow and soften. */
  zoomStartUpp: 0.032,
  zoomEndUpp: 0.064,
  /** UPP span across continent-to-world zoom where continental drainage recedes further. */
  worldFadeStartUpp: 0.1,
  worldFadeEndUpp: 0.2,
  /** Ribbon half-width cross-section outer/inner feathering at near, far (country/continent), and world zoom. */
  outerNear: 0.86,
  outerFar: 0.36,
  outerWorld: 0.24,
  innerNear: 0.62,
  innerFar: 0.08,
  /** River half-width thresholds (world units) separating minor tributaries from major trunks. */
  prominenceLo: 0.115,
  prominenceHi: 0.205,
  /** Opacity at near zoom, far (country/continent) zoom, and world zoom for minor vs major rivers. */
  alphaNear: 0.88,
  alphaFarMinor: 0.08,
  alphaFarMajor: 0.5,
  alphaWorldMinor: 0.05,
  alphaWorldMajor: 0.36,
  /** Base water color (near) and desaturated slate-teal tint blended in at country/continent/world zoom. */
  dayColor: '#458496',
  dayFarTint: [0.84, 0.98, 1.02] as LinearRgb,
  nightColor: '#255c78',
  nightFarTint: [0.72, 0.88, 1.04] as LinearRgb,
  farDesatMix: 0.48,
  worldDesatMix: 0.16,
  /** Emissive and roughness response across zoom (shinier near, matte/quiet far). */
  dayEmissive: '#1d5466',
  nightEmissive: '#123850',
  dayEmissiveIntensity: 0.06,
  nightEmissiveIntensity: 0.13,
  lensEmissiveIntensity: 0.025,
  farEmissiveDamp: 0.78,
  roughnessNearDay: 0.24,
  roughnessNearNight: 0.26,
  roughnessFarBoost: 0.38,
  /** Maximum terrain-vertex darkening along river channels so beds stay fresh under softened ribbons. */
  bedTintMax: 0.3,
} as const

/** Sunlit cartographic land-cover family palettes (linear RGB, sRGB^2) and day/night/AO weights. */
export const COVER_PALETTE = {
  /** Ambient-occlusion luminance envelope applied to cover families. */
  aoBase: 0.72,
  aoScale: 0.28,
  aoMin: 0.6,
  aoMax: 1.15,
  /** Night moonlight multiplier over lifted day family colours (keeps night deep yet legible). */
  nightTint: [0.25, 0.31, 0.41] as LinearRgb,
  /** Continent seat dry tint and far-zoom village blush. */
  drySeatDay: [0.52, 0.46, 0.2] as LinearRgb,
  drySeatNight: [0.14, 0.16, 0.14] as LinearRgb,
  townTintDay: [0.64, 0.43, 0.2] as LinearRgb,
  townTintNight: [0.32, 0.24, 0.16] as LinearRgb,
  /** 1: Woodland — sunlit broadleaf canopy -> deep pine & sunlit olive-green scrub. */
  woodland: {
    wetDeep: [0.032, 0.205, 0.052] as LinearRgb,
    wetSun: [0.082, 0.325, 0.072] as LinearRgb,
    wetGlade: [0.165, 0.405, 0.1] as LinearRgb,
    dryPine: [0.052, 0.2, 0.082] as LinearRgb,
    dryScrub: [0.135, 0.28, 0.095] as LinearRgb,
    dryClear: [0.265, 0.355, 0.13] as LinearRgb,
  },
  /** 2: Farmland — sunlit wheat & vivid spring crops -> warm harvest stubble & golden-ochre loam. */
  farmland: {
    wetWheat: [0.625, 0.51, 0.095] as LinearRgb,
    wetCrop: [0.115, 0.41, 0.072] as LinearRgb,
    wetLoam: [0.375, 0.24, 0.082] as LinearRgb,
    dryStubble: [0.665, 0.555, 0.165] as LinearRgb,
    dryStraw: [0.535, 0.43, 0.105] as LinearRgb,
    dryEarth: [0.425, 0.295, 0.112] as LinearRgb,
    seamDarken: 0.74,
    seamMix: 0.55,
  },
  /** 3: Pasture — fresh spring meadow green -> bright sunlit chartreuse-meadow & warm hay-green. */
  pasture: {
    wetGrass: [0.155, 0.495, 0.078] as LinearRgb,
    wetSun: [0.265, 0.605, 0.105] as LinearRgb,
    wetHedge: [0.068, 0.27, 0.05] as LinearRgb,
    dryYellow: [0.405, 0.515, 0.12] as LinearRgb,
    dryHay: [0.53, 0.605, 0.16] as LinearRgb,
    dryEdge: [0.245, 0.335, 0.085] as LinearRgb,
  },
  /** 4: Heath & Moor — muted plum-heather & highland moss -> warm rose-taupe moor & russet bracken. */
  heath: {
    wetMoss: [0.195, 0.235, 0.175] as LinearRgb,
    wetHeather: [0.375, 0.145, 0.32] as LinearRgb,
    wetPeat: [0.185, 0.12, 0.125] as LinearRgb,
    dryMoor: [0.425, 0.295, 0.255] as LinearRgb,
    dryBracken: [0.49, 0.215, 0.145] as LinearRgb,
    dryPeat: [0.295, 0.19, 0.16] as LinearRgb,
    peatWeightBase: 0.2,
    peatWeightDetail: 0.28,
  },
  /** 5: Wetland — lush viridian-teal fen & pools -> sunlit sage-reed marsh & cool clay silt. */
  wetland: {
    wetSedge: [0.055, 0.335, 0.215] as LinearRgb,
    wetReed: [0.115, 0.42, 0.175] as LinearRgb,
    wetPool: [0.065, 0.425, 0.52] as LinearRgb,
    dryMud: [0.315, 0.365, 0.245] as LinearRgb,
    drySedge: [0.215, 0.345, 0.185] as LinearRgb,
    drySalt: [0.56, 0.61, 0.54] as LinearRgb,
  },
  /** 6: Steppe — warm golden-sage grassland -> natural sunlit ochre sand & amber dunes. */
  steppe: {
    wetSage: [0.335, 0.375, 0.155] as LinearRgb,
    wetGrass: [0.465, 0.455, 0.175] as LinearRgb,
    drySand: [0.715, 0.535, 0.195] as LinearRgb,
    drySlip: [0.545, 0.365, 0.125] as LinearRgb,
    dryCrest: [0.83, 0.68, 0.285] as LinearRgb,
  },
  /** 7: Orchard & Vineyard — crisp olive-vine rows over warm Mediterranean terracotta earth. */
  orchard: {
    wetSoil: [0.555, 0.22, 0.092] as LinearRgb,
    wetVine: [0.125, 0.305, 0.062] as LinearRgb,
    drySoil: [0.665, 0.285, 0.115] as LinearRgb,
    dryOlive: [0.245, 0.275, 0.095] as LinearRgb,
  },
} as const

/** Altitude belts, alpine granite/slate aspect shading, rock ribs, and snow line for cited summits. */
export const SUMMIT_LOOK = {
  /** Foothill conifer skirt framing mountain bases without washing over lowland countries. */
  coniferLo: 1.04,
  coniferHi: 1.32,
  coniferFadeLo: 1.52,
  coniferFadeHi: 1.82,
  coniferStrength: 0.28,
  coniferDay: [0.07, 0.245, 0.08] as LinearRgb,
  coniferNight: [0.028, 0.068, 0.062] as LinearRgb,
  /** Alpine bare granite & slate rock belt on cited mountains and steep cliffs. */
  rockAltLo: 1.44,
  rockAltHi: 1.94,
  rockSlopeLo: 0.78,
  rockSlopeHi: 1.38,
  graniteDay: [0.39, 0.38, 0.355] as LinearRgb,
  graniteNight: [0.14, 0.175, 0.215] as LinearRgb,
  slateDay: [0.1, 0.125, 0.165] as LinearRgb,
  slateNight: [0.028, 0.044, 0.066] as LinearRgb,
  /** Snow line reserving snow caps for the tallest cited summits with exposed rock ribs. */
  snowLineBase: 1.88,
  snowLineMacroNoise: 0.3,
  snowLineMidNoise: 0.22,
  snowRamp: 0.4,
  snowHoldSlopeLo: 0.3,
  snowHoldSlopeHi: 0.72,
  snowRibLo: 0.42,
  snowRibHi: 0.74,
  snowRibCut: 0.88,
  snowSunDay: [0.95, 0.965, 0.985] as LinearRgb,
  snowShadowDay: [0.38, 0.51, 0.68] as LinearRgb,
  snowSunNight: [0.54, 0.64, 0.76] as LinearRgb,
  snowShadowNight: [0.19, 0.28, 0.41] as LinearRgb,
  /** Faceted normal weight on alpine heights and cliffs so directional sun carves sharp peaks. */
  facetFlatWeight: 0.88,
  facetAltLo: 1.08,
  facetAltHi: 1.48,
  /** Matching vertex base-color snow thresholds in terrainMesh.ts. */
  vertexSnowHn: 0.6,
  vertexSnowHAbove: 1.86,
} as const
