// The light over the map at an hour of the day: sun or moon, sky and air. Linear radiance.

export type Vec3 = [number, number, number]

export interface Daylight {
  /** Height of the sun over the horizon, degrees. */
  elevation: number
  sunDir: Vec3
  /** Where the light comes from: the sun, or the moon once the sun is down. */
  light: Vec3
  sun: Vec3
  zenith: Vec3
  horizon: Vec3
  glow: Vec3
  amb: Vec3
  haze: number
  exposure: number
  /** 0 by day, 1 in full night. */
  night: number
}

type Sky = Pick<Daylight, 'sun' | 'zenith' | 'horizon' | 'glow' | 'amb' | 'haze' | 'exposure' | 'night'> & { at: number }

/** Skies by the height of the sun in degrees. */
const SKIES: Sky[] = [
  {
    at: -14,
    sun: [0.2, 0.29, 0.5],
    zenith: [0.005, 0.0095, 0.028],
    horizon: [0.017, 0.032, 0.068],
    glow: [0, 0, 0],
    amb: [0.05, 0.075, 0.145],
    haze: 0.003,
    exposure: 2.3,
    night: 1,
  },
  {
    at: -5,
    sun: [0.34, 0.3, 0.46],
    zenith: [0.03, 0.05, 0.135],
    horizon: [0.2, 0.15, 0.23],
    glow: [0.85, 0.3, 0.13],
    amb: [0.2, 0.21, 0.36],
    haze: 0.0024,
    exposure: 1.95,
    night: 0.72,
  },
  {
    at: 2,
    sun: [2.6, 1.05, 0.38],
    zenith: [0.1, 0.18, 0.43],
    horizon: [0.56, 0.4, 0.37],
    glow: [1.75, 0.72, 0.24],
    amb: [0.42, 0.42, 0.57],
    haze: 0.0024,
    exposure: 1.35,
    night: 0.22,
  },
  {
    at: 14,
    sun: [4.0, 2.65, 1.45],
    zenith: [0.13, 0.235, 0.52],
    horizon: [0.7, 0.62, 0.52],
    glow: [1.15, 0.68, 0.34],
    amb: [0.46, 0.52, 0.66],
    haze: 0.0026,
    exposure: 0.94,
    night: 0,
  },
  {
    at: 50,
    sun: [4.3, 3.75, 3.05],
    zenith: [0.125, 0.275, 0.64],
    horizon: [0.55, 0.69, 0.85],
    glow: [0.42, 0.36, 0.27],
    amb: [0.345, 0.455, 0.63],
    haze: 0.0026,
    exposure: 0.78,
    night: 0,
  },
]

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
function unit(x: number, y: number, z: number): Vec3 {
  const l = Math.hypot(x, y, z) || 1
  return [x / l, y / l, z / l]
}

/** The light never lies lower than this, or a range would keep a whole valley and its towns in the dark for hours. */
const LOW = 0.42

/** The sun rises over the right edge of the map at six and sets over the left at eighteen. */
export function daylight(hour: number): Daylight {
  const turn = ((hour - 6) / 12) * Math.PI,
    elevation = Math.sin(turn) * 52,
    el = (elevation / 180) * Math.PI
  const sunDir = unit(Math.cos(turn) * Math.cos(el), Math.sin(el), 0.62 * Math.cos(el) * (elevation > 0 ? 1 : 0.8))
  let i = 0
  while (i < SKIES.length - 2 && elevation > SKIES[i + 1].at) i++
  const a = SKIES[i],
    b = SKIES[i + 1],
    t = smooth(a.at, b.at, elevation)
  const mix = (p: number, q: number) => p + (q - p) * t
  const mix3 = (p: Vec3, q: Vec3): Vec3 => [mix(p[0], q[0]), mix(p[1], q[1]), mix(p[2], q[2])]
  // Below the horizon the moon takes over. Both fade out where they swap, so no shadow jumps.
  const up = elevation > -2.2,
    strength = up ? smooth(-2.2, 0.4, elevation) : smooth(-2.2, -4, elevation)
  const sun = mix3(a.sun, b.sun)
  return {
    elevation,
    sunDir,
    light: up ? unit(sunDir[0], Math.max(sunDir[1], LOW), sunDir[2]) : unit(-0.48, 0.62, 0.6),
    sun: [sun[0] * strength, sun[1] * strength, sun[2] * strength],
    zenith: mix3(a.zenith, b.zenith),
    horizon: mix3(a.horizon, b.horizon),
    glow: mix3(a.glow, b.glow),
    amb: mix3(a.amb, b.amb),
    haze: mix(a.haze, b.haze),
    exposure: mix(a.exposure, b.exposure),
    night: mix(a.night, b.night),
  }
}
