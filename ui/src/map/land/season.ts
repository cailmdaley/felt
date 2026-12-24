// What time of year it is in every place of the land, and how warm.
//
// `climate.ts` says where on a globe the map lies and where the sun stands on a day of the year. So
// one end has winter while the other has summer, and they change over as the year goes. Everything
// that knows of seasons (snow, leaves, grass, sea ice, the sun's height) asks the few functions
// here, so that a wood in autumn colour and the first snow above it always agree.
//
// `Season` is worked out once for a day. Shaders read the same through `SEASON`.
import { declinationOn, DEGREES, FARTHEST, latitude } from './climate.js'
import { EARTH, vec3 } from './earth.js'

const { PI, sin, cos } = Math
const RAD = PI / 180

export interface Season {
  /** Days since the year began. */
  day: number
  /** How much of summer it is in the north, 1 on the warmest day and -1 on the coldest; and how much of autumn, -1 in spring. */
  summer: number
  autumn: number
  /** How far north of the equator the sun stands, radians. */
  sun: number
}

const YEAR = 365.24
/** The warmest day in the north: a month after the sun stands highest. */
const WARMEST = 200

export function seasonOf(day: number): Season {
  const turn = ((day - WARMEST) / YEAR) * 2 * PI
  return { day, summer: cos(turn), autumn: sin(turn), sun: declinationOn(day) * RAD }
}

/** The numbers of the climate, shared by the code here and the shaders. */
const CLIMATE = {
  /** Mean warmth of the year at the sea on the equator, °C, and what a squared degree of latitude takes. */
  warm: 21,
  pole: 0.0066,
  /** How far a degree of latitude spreads winter and summer. */
  swing: 0.3,
  /** What a world unit of height takes: some 1100 m of mountain. */
  lapse: 7,
} as const

/** Warmth of the air on that day, °C. */
export function air(s: Season, z: number, height: number): number {
  const d = latitude(z)
  return CLIMATE.warm - CLIMATE.pole * d * d + CLIMATE.swing * d * s.summer - CLIMATE.lapse * height
}

/** The sun is drawn as if places lay nearer the equator than they do, so that no winter day is too short to look at the map. */
export const SUN_LATITUDE = 0.7

/** Where the sun stands: right of the map is east, near is south. `lat` in degrees. */
export function sunAt(hour: number, sun: number, lat: number): [number, number, number] {
  const h = ((hour - 12) / 12) * PI,
    p = lat * RAD * SUN_LATITUDE
  return [-cos(sun) * sin(h), sin(p) * sin(sun) + cos(p) * cos(sun) * cos(h), sin(p) * cos(sun) * cos(h) - cos(p) * sin(sun)]
}

/** What the shaders are told. `up`: the light is the sun's, not the moon's. */
export function seasonUniforms(s: Season, hour: number, up: boolean): Record<'uYear' | 'uArc', number[]> {
  const h = ((hour - 12) / 12) * PI
  return {
    uYear: [s.summer, s.autumn, sin(s.sun), cos(s.sun)],
    uArc: [sin(s.sun), cos(s.sun) * cos(h), -cos(s.sun) * sin(h), +up],
  }
}

/** A number as GLSL wants it, with its point. */
const f = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n))

/** The light never lies lower than this, or a range would keep a whole valley and its towns in the dark for hours. */
export const LOW = 0.42

/** The same for shaders. `lat` is radians, warmth °C. */
export const SEASON = `
uniform vec4 uYear,uArc; uniform vec3 uLight; // see seasonUniforms · where the light comes from in the middle of the page
float latAt(float z){ return clamp(-z*${f(DEGREES)},-${f(FARTHEST)},${f(FARTHEST)})*.01745329; }
/* How much of summer and of autumn it is: -1 to 1. Near the equator there is neither. */
vec2 yearAt(float lat){ return uYear.xy*clamp(lat*1.7,-1.,1.); }
float airAt(float lat,float h){ float d=lat*57.29578; return ${f(CLIMATE.warm)}-${f(CLIMATE.pole)}*d*d+${f(CLIMATE.swing)}*d*uYear.x-${f(CLIMATE.lapse)}*max(h,0.); }
/* The sun over a place, or the moon. */
vec3 lightAt(float z){ if(uArc.w<.5) return uLight; float p=latAt(z)*${f(SUN_LATITUDE)}, s=sin(p), c=cos(p); return normalize(vec3(uArc.z,max(s*uArc.x+c*uArc.y,${f(LOW)}),s*uArc.y-c*uArc.x)); }
/* How many of the trees keep their needles: \`n\` is the slowest noise there. */
float needles(float lat,float h,float n){ return smoothstep(.55,1.5,h+(n-.5)*2.2+(abs(lat)-.45)*1.5); }
/* Broad leaves: how many hang (0 to 1), and how far they have turned. */
float leafed(float t,vec2 yr){ return smoothstep(1.,7.,t+yr.y*3.); }
float turned(float t,vec2 yr){ return smoothstep(.10,.38,yr.y)*smoothstep(16.,8.,t); }
vec3 leaves(float t,vec2 yr,float hue,float lush){
  vec3 g=mix(mix(vec3(.070,.066,.018),vec3(.105,.082,.020),hue),mix(vec3(.030,.070,.014),vec3(.066,.100,.018),hue),lush); g=mix(g,vec3(.090,.150,.022),max(-yr.y,0.)*smoothstep(18.,9.,t)*.7);
  vec3 red=mix(mix(vec3(.115,.060,.036),vec3(.150,.090,.034),smoothstep(.10,.40,hue)),vec3(.180,.130,.042),smoothstep(.55,.85,hue)); return mix(g,red,turned(t,yr)*.92); }
const vec3 SNOW=${vec3(EARTH.snow)};
`
