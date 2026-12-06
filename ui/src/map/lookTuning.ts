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
  zoomStartUpp: 0.03,
  zoomEndUpp: 0.056,
  /** UPP span across continent-to-world zoom where continental drainage recedes further. */
  worldFadeStartUpp: 0.1,
  worldFadeEndUpp: 0.2,
  /** Ribbon half-width cross-section outer/inner feathering at near, far (country/continent), and world zoom. */
  outerNear: 0.86,
  outerFar: 0.28,
  outerWorld: 0.2,
  innerNear: 0.62,
  innerFar: 0.02,
  /** River half-width thresholds (world units) separating minor tributaries from major trunks. */
  prominenceLo: 0.115,
  prominenceHi: 0.215,
  /** Opacity at near zoom, far (country/continent) zoom, and world zoom for minor vs major rivers. */
  alphaNear: 0.88,
  alphaFarMinor: 0.06,
  alphaFarMajor: 0.38,
  alphaWorldMinor: 0.05,
  alphaWorldMajor: 0.32,
  /** Base water color (near) and desaturated slate-teal tint blended in at country/continent/world zoom. */
  dayColor: '#4d8694',
  dayFarTint: [0.84, 0.98, 1.02] as LinearRgb,
  nightColor: '#255c78',
  nightFarTint: [0.72, 0.88, 1.04] as LinearRgb,
  farDesatMix: 0.68,
  worldDesatMix: 0.16,
  /** Emissive and roughness response across zoom (shinier near, matte/quiet far). */
  dayEmissive: '#1d5466',
  nightEmissive: '#123850',
  dayEmissiveIntensity: 0.055,
  nightEmissiveIntensity: 0.13,
  lensEmissiveIntensity: 0.025,
  farEmissiveDamp: 0.85,
  roughnessNearDay: 0.24,
  roughnessNearNight: 0.26,
  roughnessFarBoost: 0.38,
  /** Maximum terrain-vertex darkening along river channels so beds stay fresh under softened ribbons. */
  bedTintMax: 0.26,
} as const

/** Sunlit cartographic land-cover family palettes (linear RGB, sRGB^2) and day/night/AO weights. */
export const COVER_PALETTE = {
  /** Ambient-occlusion luminance envelope applied to cover families. */
  aoBase: 0.7,
  aoScale: 0.3,
  aoMin: 0.58,
  aoMax: 1.22,
  /** Night moonlight multiplier over lifted day family colours (keeps night deep yet legible). */
  nightTint: [0.26, 0.32, 0.42] as LinearRgb,
  /** Continent seat dry tint and far-zoom village blush. */
  drySeatDay: [0.56, 0.49, 0.29] as LinearRgb,
  drySeatNight: [0.14, 0.16, 0.14] as LinearRgb,
  townTintDay: [0.62, 0.45, 0.27] as LinearRgb,
  townTintNight: [0.32, 0.24, 0.16] as LinearRgb,
  /** 1: Woodland — sunlit broadleaf canopy -> airy sage-pine & olive scrub. */
  woodland: {
    wetDeep: [0.068, 0.195, 0.072] as LinearRgb,
    wetSun: [0.145, 0.315, 0.095] as LinearRgb,
    wetGlade: [0.245, 0.395, 0.135] as LinearRgb,
    dryPine: [0.115, 0.195, 0.125] as LinearRgb,
    dryScrub: [0.255, 0.28, 0.145] as LinearRgb,
    dryClear: [0.415, 0.375, 0.21] as LinearRgb,
  },
  /** 2: Farmland — sunlit wheat & spring crops -> pale parchment stubble & warm ochre fallow. */
  farmland: {
    wetWheat: [0.58, 0.495, 0.135] as LinearRgb,
    wetCrop: [0.185, 0.405, 0.105] as LinearRgb,
    wetLoam: [0.385, 0.295, 0.13] as LinearRgb,
    dryStubble: [0.645, 0.56, 0.24] as LinearRgb,
    dryStraw: [0.545, 0.45, 0.165] as LinearRgb,
    dryEarth: [0.44, 0.36, 0.185] as LinearRgb,
    seamDarken: 0.76,
    seamMix: 0.5,
  },
  /** 3: Pasture — fresh spring meadow -> warm sunlit hay & golden-sage dry grass. */
  pasture: {
    wetGrass: [0.22, 0.46, 0.11] as LinearRgb,
    wetSun: [0.34, 0.565, 0.155] as LinearRgb,
    wetHedge: [0.12, 0.275, 0.075] as LinearRgb,
    dryYellow: [0.605, 0.515, 0.17] as LinearRgb,
    dryHay: [0.705, 0.615, 0.245] as LinearRgb,
    dryEdge: [0.405, 0.34, 0.135] as LinearRgb,
  },
  /** 4: Heath & Moor — sunlit lilac-heather & sage-lichen moss -> parchment moor & warm rose-ochre bracken. */
  heath: {
    wetMoss: [0.205, 0.3, 0.175] as LinearRgb,
    wetHeather: [0.385, 0.225, 0.345] as LinearRgb,
    wetPeat: [0.205, 0.165, 0.155] as LinearRgb,
    dryMoor: [0.465, 0.405, 0.315] as LinearRgb,
    dryBracken: [0.495, 0.31, 0.215] as LinearRgb,
    dryPeat: [0.32, 0.265, 0.215] as LinearRgb,
    peatWeightBase: 0.22,
    peatWeightDetail: 0.3,
  },
  /** 5: Wetland — cool seafoam-sage fen & bright pools -> pale clay flats & chalky salt pans. */
  wetland: {
    wetSedge: [0.11, 0.305, 0.215] as LinearRgb,
    wetReed: [0.185, 0.385, 0.185] as LinearRgb,
    wetPool: [0.115, 0.415, 0.425] as LinearRgb,
    dryMud: [0.475, 0.425, 0.345] as LinearRgb,
    drySedge: [0.365, 0.345, 0.225] as LinearRgb,
    drySalt: [0.765, 0.725, 0.655] as LinearRgb,
  },
  /** 6: Steppe — airy silver-sage grassland -> warm parchment sand & ochre dunes. */
  steppe: {
    wetSage: [0.28, 0.395, 0.195] as LinearRgb,
    wetGrass: [0.425, 0.475, 0.215] as LinearRgb,
    drySand: [0.745, 0.63, 0.275] as LinearRgb,
    drySlip: [0.555, 0.44, 0.185] as LinearRgb,
    dryCrest: [0.865, 0.77, 0.395] as LinearRgb,
  },
  /** 7: Orchard & Vineyard — crisp olive-vine rows over sunlit limestone-ochre / warm terracotta soil. */
  orchard: {
    wetSoil: [0.495, 0.355, 0.195] as LinearRgb,
    wetVine: [0.155, 0.355, 0.1] as LinearRgb,
    drySoil: [0.615, 0.425, 0.225] as LinearRgb,
    dryOlive: [0.3, 0.35, 0.175] as LinearRgb,
  },
} as const

/** Altitude belts, alpine granite/slate aspect shading, rock ribs, and snow line for cited summits. */
export const SUMMIT_LOOK = {
  /** Foothill conifer skirt framing mountain bases without darkening lowland countries. */
  coniferLo: 0.9,
  coniferHi: 1.18,
  coniferFadeLo: 1.4,
  coniferFadeHi: 1.72,
  coniferStrength: 0.36,
  coniferDay: [0.095, 0.22, 0.105] as LinearRgb,
  coniferNight: [0.028, 0.068, 0.062] as LinearRgb,
  /** Alpine bare granite & slate rock belt on cited mountains and steep cliffs. */
  rockAltLo: 1.38,
  rockAltHi: 1.88,
  rockSlopeLo: 0.44,
  rockSlopeHi: 0.82,
  graniteDay: [0.48, 0.47, 0.44] as LinearRgb,
  graniteNight: [0.14, 0.175, 0.215] as LinearRgb,
  slateDay: [0.095, 0.12, 0.16] as LinearRgb,
  slateNight: [0.028, 0.044, 0.066] as LinearRgb,
  /** Snow line lowered so k>=3 peaks read clearly as sculpted alpine summits with exposed rock ribs. */
  snowLineBase: 1.72,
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
  vertexSnowHn: 0.54,
  vertexSnowHAbove: 1.7,
} as const
