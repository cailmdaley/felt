// The pigments of the land and the sea, linear. The shaders mix them for every
// pixel of the map, and `still.ts` for every cell of a small picture of it, so
// that both show the same earth.
import type { Vec3 } from './daylight.js'

export const EARTH = {
  /** Quiet ground is gold and freshly worked ground is green, each between two tones. */
  dry: [[0.33, 0.232, 0.092], [0.215, 0.165, 0.068]],
  wet: [[0.04, 0.112, 0.02], [0.098, 0.158, 0.03]],
  /** The same in the tropics (savanna on red earth, and deep green), in winter (straw, and grass gone dull), in spring and in autumn (russet grass and heather). */
  hotDry: [[0.385, 0.255, 0.085], [0.3, 0.15, 0.07]],
  hotWet: [[0.022, 0.098, 0.02], [0.075, 0.16, 0.022]],
  coldDry: [[0.205, 0.16, 0.105], [0.15, 0.12, 0.08]],
  coldWet: [[0.05, 0.086, 0.034], [0.085, 0.11, 0.045]],
  springDry: [0.215, 0.205, 0.07],
  springWet: [[0.058, 0.165, 0.022], [0.125, 0.2, 0.028]],
  fallDry: [[0.265, 0.125, 0.05], [0.165, 0.09, 0.088]],
  fallWet: [0.135, 0.14, 0.034],
  /** Stray notes: bare, banded badland. */
  bad: [[0.4, 0.175, 0.09], [0.53, 0.365, 0.22]],
  /** Cited notes: needles, on quiet and on worked ground, and broad leaves that have fallen. */
  fir: [[0.05, 0.056, 0.022], [0.016, 0.046, 0.02]],
  bare: [0.074, 0.058, 0.047],
  rock: [[0.112, 0.104, 0.1], [0.27, 0.238, 0.205]],
  /** The beach, cold and hot. */
  sand: [[0.36, 0.32, 0.25], [0.53, 0.44, 0.31]],
  snow: [0.45, 0.495, 0.57],
  /** The sea: its bed and its depths, towards the poles and in the tropics; how fast water takes light, and what light it gives back over the shelf. */
  bed: [[0.24, 0.225, 0.175], [0.42, 0.36, 0.25]],
  deep: [[0.008, 0.036, 0.062], [0.004, 0.034, 0.074]],
  takes: [[2.1, 0.8, 0.78], [1.7, 0.44, 0.3]],
  shelf: [[0.004, 0.028, 0.026], [0, 0.066, 0.066]],
} as const satisfies Record<string, Vec3 | readonly [Vec3, Vec3]>

/** A pigment as GLSL writes it. */
export const vec3 = (c: readonly [number, number, number]): string => `vec3(${c.map(v => (Number.isInteger(v) ? v.toFixed(1) : String(v))).join(',')})`
