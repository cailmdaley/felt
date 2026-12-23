/**
 * Where on a globe the map lies, and how the sun stands over it on a day of
 * the year. The equator is the world's own middle line, z = 0, which the
 * layout keeps in the middle of the largest continent. It does not follow the
 * edges of the land, so a place keeps its climate as the map grows.
 */

const RAD = Math.PI / 180
/** Degrees of latitude to a world unit. North is toward negative z. */
export const DEGREES = 0.8
/** The map ends short of the poles, however far the land reaches. */
export const FARTHEST = 75
const TILT = 23.44

/** Degrees north of the equator; south of it is negative. */
export const latitude = (z: number): number => Math.min(FARTHEST, Math.max(-FARTHEST, -z * DEGREES)) + 0

/** Days since the year began, with the hours as a fraction. */
export const dayOfYear = (at: Date): number => (at.getTime() - Date.UTC(at.getUTCFullYear(), 0, 1)) / 86_400_000

/** How far north the sun stands overhead, in degrees. */
export const declination = (at: Date): number => declinationOn(dayOfYear(at))

/** The same for a number of days since the year began. */
export function declinationOn(n: number): number {
  const turn = (2 * Math.PI) / 365.24
  // the earth runs faster round the sun in January than in July
  const along = turn * (n + 10) + 2 * 0.0167 * Math.sin(turn * (n - 2))
  return Math.asin(-Math.sin(TILT * RAD) * Math.cos(along)) / RAD
}

/** Half the arc the sun is up for, in radians: 0 in polar night, a half turn under the midnight sun. */
const halfDay = (lat: number, dec: number): number =>
  Math.acos(Math.min(1, Math.max(-1, -Math.tan(lat * RAD) * Math.tan(dec * RAD))))

/** Hours of daylight. */
export const dayLength = (lat: number, dec: number): number => (24 / Math.PI) * halfDay(lat, dec)

/** Height of the sun at noon, in degrees over the horizon. */
export const noonHeight = (lat: number, dec: number): number => 90 - Math.abs(lat - dec)

/** Sunlight on level ground through a whole day, where 1 is a sun that never leaves the zenith. */
export function sunlight(lat: number, dec: number): number {
  const h = halfDay(lat, dec)
  return Math.max(0, (h * Math.sin(lat * RAD) * Math.sin(dec * RAD) + Math.cos(lat * RAD) * Math.cos(dec * RAD) * Math.sin(h)) / Math.PI)
}
