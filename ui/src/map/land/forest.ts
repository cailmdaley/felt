// The forests, seen close enough to tell the trees apart.
//
// Where a forest stands is the land's business: it is in the ground's colour map, grown from what
// is cited. This only plants it. Each kind is modelled leaf by leaf and has its portrait drawn once,
// with its normals; the broad-leaved ones a second time as they are in winter, bare. Every tree on the land is then a flat card that turns to face the eye, from
// whichever side the map is seen, while its light keeps coming from where the sun is. Far away, one card holds
// a small stand of trees, and beyond that the ground's own canopy takes over.
import type { Frame, Standing, View } from './engine.js'
import type { Gl, Source, Uniforms } from './gl.js'
import type { TownPlan } from './plan.js'
import type { Land } from './raise.js'
import { spread, whole, type Steps } from './spread.js'
import * as S from './shaders.js'

const { min, max, sin, cos, floor, hypot, PI, sqrt, pow } = Math

/** Down from the horizon, how the portraits are taken. */
const PITCH = 0.52
/** Trees along a side of a tile, and the space each has at the near level. */
const SIDE = 16,
  SPACE = 0.125
/** Portraits: this many across, and three rows: single trees, stands, and then bare trees and bare stands side by side. */
const KINDS = 8,
  ROWS = 3,
  CELL = 256,
  CELL_SMALL = 192
/** Squares along a side of the map of what people keep clear of trees. */
const CLEAR = 1024

/** A leaf cluster of a model: place, size, the way it faces, tint and openness to the sky; `wood` is 1 for bark, 0 for leaves, below zero for needles. */
type Leaf = [x: number, y: number, z: number, size: number, nx: number, ny: number, nz: number, tint: number, open: number, wood: number]

function random(seed: number): () => number {
  let a = seed * 0x9e3779b9
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function trunk(out: Leaf[], height: number, width: number, lean: number): void {
  for (let i = 0; i < 26; i++) {
    const t = i / 25
    out.push([lean * t * t, t * height, 0, width * (1.25 - t), 0, 0.25, 0.97, 0.9, 0.5, 1])
  }
}

/** A spruce: whorls of boughs that droop and lift again at their tips, dark between one whorl and the next, under a bare leader. */
function spruce(seed: number, wide: number): Leaf[] {
  const r = random(seed),
    out: Leaf[] = []
  trunk(out, 0.93, 0.017, 0)
  /** A spray of needles at a point, lying along a direction: its slant in the portrait, less 7, goes in `wood`. */
  const spray = (x: number, y: number, z: number, size: number, dx: number, dy: number, dz: number, tint: number, open: number): void => {
    const slant = Math.atan2(dy * cos(PITCH) - dz * sin(PITCH), dx)
    out.push([x, y, z, size, dx * 0.8, 0.5, dz * 0.8, tint, open, slant - 7])
  }
  for (let y = 0.16; y < 0.97; y += 0.026 + 0.026 * (1 - y)) {
    const reach = wide * pow(1 - y, 0.8) * min(1, 0.6 + 2.4 * (y - 0.16)) + 0.006,
      boughs = 5 + floor(6 * (1 - y)),
      size = 0.007 + 0.0075 * (1 - y)
    for (let b = 0, a = r() * 6; b < boughs; b++, a += (2 * PI) / boughs + (r() - 0.5) * 0.6) {
      const long = reach * (0.62 + 0.5 * r()),
        from = y + (r() - 0.5) * 0.02,
        droop = 0.45 + 0.25 * r(),
        tint = 0.4 + 0.2 * r(),
        n = 4 + floor(long * 95)
      for (let k = 1; k <= n; k++) {
        const t = k / n,
          fan = ((k % 2) * 2 - 1) * (0.35 + 0.5 * r()),
          side = fan * long * 0.42 * t * (1.15 - t),
          turn = a + fan * 0.75
        spray(
          cos(a) * long * t - sin(a) * side,
          from - droop * long * t * (1.25 - 0.55 * t) + (r() - 0.5) * 0.006,
          sin(a) * long * t + cos(a) * side,
          size * (0.8 + 0.5 * r()),
          cos(turn),
          -droop * (1.25 - 1.1 * t),
          sin(turn),
          tint + 0.36 * t * t * (0.6 + 0.4 * r()),
          0.06 + 0.94 * pow(t, 1.5),
        )
      }
    }
  }
  for (let i = 0; i < 7; i++) spray(0, 0.945 + i * 0.009, 0, 0.0065 - i * 0.0005, 0.12 * (i % 2 ? 1 : -1), 1, 0, 0.85, 0.9)
  return out
}

/** A broad crown: clumps of leaves at the ends of the limbs. `low` is where it starts, `tall` its height over its width. */
function crown(seed: number, wide: number, low: number, clumps: number): Leaf[] {
  const r = random(seed),
    out: Leaf[] = [],
    lean = (r() - 0.5) * 0.07,
    mid = (1 + low) / 2,
    high = (1 - low) / 2
  trunk(out, mid, 0.03, lean)
  const balls: [number, number, number, number][] = []
  for (let i = 0; i < clumps; i++) {
    const a = i * 2.4 + r() * 0.8,
      up = 1 - (2 * (i + 0.5)) / clumps,
      ring = sqrt(max(0, 1 - up * up)),
      s = 0.62 + 0.3 * r()
    balls.push([lean + cos(a) * ring * wide * s, mid + up * high * s, sin(a) * ring * wide * s, wide * (0.2 + 0.2 * r() * r() + 0.08 * r())])
  }
  for (const [bx, by, bz, br] of balls) {
    const tone = 0.88 + 0.24 * r()
    for (let k = 0; k < 330; k++) {
      const u = r() * 2 - 1,
        a = r() * 2 * PI,
        q = sqrt(1 - u * u),
        n: [number, number, number] = [cos(a) * q, u, sin(a) * q],
        d = br * (0.55 + 0.75 * r()),
        x = bx + n[0] * d,
        y = by + n[1] * d * 0.82,
        z = bz + n[2] * d
      // how far out of the whole crown it sits decides how much sky it sees
      const out1 = hypot((x - lean) / wide, (y - mid) / high, z / wide),
        open = min(1, max(0.08, (out1 - 0.35) * 1.15)) * (0.55 + 0.45 * max(0, n[1] * 0.5 + 0.5))
      const m = [
          n[0] * 0.4 + ((x - lean) / wide) * 0.7 + (r() - 0.5) * 0.9,
          n[1] * 0.4 + ((y - mid) / high) * 0.6 + 0.15 + (r() - 0.5) * 0.9,
          n[2] * 0.4 + (z / wide) * 0.7 + (r() - 0.5) * 0.9,
        ],
        l = hypot(m[0], m[1], m[2]) || 1
      out.push([x, y, z, 0.0075 + 0.006 * r(), m[0] / l, m[1] / l, m[2] / l, tone * (0.62 + 0.76 * r()), open * (0.7 + 0.3 * r()), 0])
    }
  }
  return out
}

/** A broad-leaved tree in winter: limbs that fork and fork again until they are twigs, as high and as wide as its `crown`. */
function bare(seed: number, wide: number, low: number): Leaf[] {
  const r = random(seed + 90),
    out: Leaf[] = []
  const limb = (from: number[], a: number, rise: number, long: number, width: number, depth: number): void => {
    const n = Math.ceil(long / 0.006),
      at = [...from],
      sway = (r() - 0.5) * 0.9
    for (let k = 1; k <= n; k++) {
      const t = k / n,
        up = rise + 0.35 * t * (depth ? 1 : 0),
        side = a + sway * t
      at[0] += (cos(side) * cos(up) * long) / n
      at[1] += (sin(up) * long) / n
      at[2] += (sin(side) * cos(up) * long) / n
      out.push([at[0], at[1], at[2], width * (1 - 0.45 * t), 0, 0.5, 0.85, 0.7 + 0.6 * r(), 0.45 + 0.11 * depth, 1])
      // twigs leave a limb all along it, not only at its end
      if (depth > 0 && depth < 4 && t > 0.3 && r() < 0.07 * depth) limb(at, a + (r() < 0.5 ? 1 : -1) * (0.6 + 0.6 * r()), rise * 0.6 + 0.2, long * 0.45, width * 0.42, max(3, depth + 1))
    }
    if (depth === 4) return
    for (let i = 0, forks = depth === 0 ? 5 : depth === 1 ? 3 : 2, b = r() * 6; i < forks; i++, b += (2 * PI) / forks + r() * 0.6)
      limb(at, depth ? a + (i - (forks - 1) / 2) * 0.95 + (r() - 0.5) * 0.5 : b, depth ? max(0.05, rise + (r() - 0.45) * 0.9) : 0.3 + 0.8 * r(), long * (depth ? 0.7 : 0.95) * (0.8 + 0.4 * r()), width * 0.6, depth + 1)
  }
  limb([0, 0, 0], 0, PI / 2, low + 0.14, 0.021, 0)
  const top = out.reduce((h, l) => max(h, l[1]), 0),
    far = out.reduce((h, l) => max(h, hypot(l[0], l[2])), 0)
  return out.map((l) => [(l[0] / far) * wide, l[1] / top, (l[2] / far) * wide, max(0.0022, l[3]), l[4], l[5], l[6], l[7], l[8], l[9]])
}

/** The eight kinds: four that keep to the heights, four of the lowlands. */
const MODELS: (() => Leaf[])[] = [
  () => spruce(1, 0.24),
  () => spruce(2, 0.19),
  () => spruce(3, 0.27),
  () => crown(4, 0.23, 0.42, 26), // a pine, its trunk bare below
  () => crown(5, 0.36, 0.14, 52),
  () => crown(6, 0.31, 0.1, 44),
  () => crown(7, 0.4, 0.2, 56),
  () => crown(8, 0.2, 0.12, 36), // tall and narrow
]
/** The four of the lowlands without their leaves. */
const BARE: (() => Leaf[])[] = [() => bare(5, 0.36, 0.14), () => bare(6, 0.31, 0.1), () => bare(7, 0.4, 0.2), () => bare(8, 0.2, 0.12)]

/** A handful of trees standing together, as one portrait. */
function* stand(of: Leaf[][], seed: number, from: number): Steps<Leaf[]> {
  const r = random(seed + 40),
    out: Leaf[] = [],
    bald = from === KINDS
  for (let i = 0; i < (bald ? 9 : 13); i++) {
    const a = i * 2.4 + r() * 0.5,
      far = 0.4 * sqrt(i / 12) * (0.85 + 0.3 * r()),
      x = cos(a) * far,
      z = sin(a) * far,
      s = 0.3 + 0.17 * r(),
      m = of[from + floor(r() * 4)]
    for (const l of m)
      if (bald) l[3] > 0.0021 && out.push([x + l[0] * s, l[1] * s, z + l[2] * s, max(0.0017, l[3] * s * 1.15), l[4], l[5], l[6], l[7], l[8], 1])
      else if (r() < (l[9] < 0 ? 0.6 : 0.45)) out.push([x + l[0] * s, l[1] * s, z + l[2] * s, l[3] * s * (l[9] < 0 ? 1.35 : 1.6), l[4], l[5], l[6], l[7], l[8] * (0.45 + 0.55 * min(1, l[1] * 1.6)), l[9]])
    yield
  }
  return out
}

const PORTRAIT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aP; layout(location=1) in vec4 aN; layout(location=2) in vec3 aT; // place, size · normal, tint · openness, wood, cell
uniform vec2 uLean; out vec2 vQ, vG; flat out vec4 vN; flat out vec3 vT;
void main(){ vec2 q=vec2(gl_VertexID&1,gl_VertexID>>1)*2.-1.; bool spray=aT.y<0.; float a=spray?aT.y+7.:aT.y>.5?0.:fract(sin(dot(aP.xyz,vec3(127.1,311.7,74.7)))*43758.5)*6.28; vec2 r=mat2(cos(a),sin(a),-sin(a),cos(a))*(q*(spray?vec2(1.7,.5):vec2(1.,aT.y>.5?1.9:.62)))*aP.w*1.45;
  vec2 p=vec2(aP.x,aP.y*uLean.x-aP.z*uLean.y)+r; float toward=aP.y*uLean.y+aP.z*uLean.x;
  vec2 c=vec2(mod(aT.z,${KINDS}.),floor(aT.z/${KINDS}.)); vG=vec2(p.x*.92+.5,p.y*.92+(c.y==1.||c.y>1.&&c.x>3.5?.22:.05)); vec2 g=(c+vG)/vec2(${KINDS}.,${ROWS}.); vQ=q; vN=aN; vT=aT; gl_Position=vec4(g*2.-1.,-toward*.5,1.); }`
const PORTRAIT_FS = `#version 300 es
precision highp float;
in vec2 vQ, vG; flat in vec4 vN; flat in vec3 vT; layout(location=0) out vec4 oN; layout(location=1) out vec4 oC;
void main(){ if((vT.y<.5&&dot(vQ,vQ)>1.)||any(greaterThan(abs(vG-.5),vec2(.49)))) discard; vec3 n=normalize(vN.xyz+(vT.y>.5?vec3(vQ.x*.9,0.,0.):vec3(vQ.x*.22,.0,.0))); oN=vec4(n*.5+.5,1.); oC=vec4(vN.w*.5,vT.x,vT.y,1.); }`

/** What a tree reads of the land under it, and how it is lit. */
const TREE_VS =
  S.COMMON +
  S.LIT +
  `
uniform sampler2D uAlb,uMat,uClear; uniform mat4 uVP; uniform vec4 uReach,uFace; layout(location=0) in vec3 aT; // a tile: x, z, level · or one tree of a garden: x, z, and its size below zero
out vec2 vUV; flat out vec3 vC; flat out vec4 vL; flat out vec3 vA, vM, vF; flat out vec4 vS;
void main(){ int id=gl_VertexID/6, k=gl_VertexID%6; vec2 q=vec2(k==1||k==2||k==4,k==2||k==4||k==5); float gap=${SPACE}*(aT.z>0.?3.:1.);
  vec2 c=vec2(id%${SIDE},id/${SIDE}); vec2 at=floor(aT.xy/gap+.5)+c; float r0=h21(at*.731+3.7), r1=h21(at*1.13+11.1), r2=h21(at*.517+29.), r3=h21(at*.913+47.); vec2 w=(at+vec2(r0,r1)*.92)*gap; bool own=aT.z<0.; if(own){ w=aT.xy; r0=h21(w*71.3); r1=h21(w*53.7+5.); r2=h21(w*37.1+9.); r3=h21(w*91.7+2.); } vec2 uv=toUV(w);
  gl_Position=vec4(2.,2.,2.,1.); vUV=vec2(0.); vC=vA=vM=vF=vec3(0.); vL=vS=vec4(0.);
  vec4 al=textureLod(uAlb,uv,aT.z>0.?1.:0.); vec3 fire=textureLod(uLit,uv,0.).rgb;
  // no tree stands on what people built, nor hides the light of a thread
  if(!own&&(al.a<.06+.60*r2||textureLod(uMat,uv,0.).r>.25+.4*r1||textureLod(uClear,uv,0.).r>.35||max(fire.r,max(fire.g,fire.b))>.52+.12*r2)) return;
  float h=hAt(uv,0); if(h<.03) return; vec3 b=vec3(w.x,h,w.y); float d=distance(uEye,b);
  // each level grows in as the other shrinks away, and the last sinks into the ground's own canopy
  float grow=aT.z>0.?smoothstep(uReach.x,uReach.y,d)*(1.-smoothstep(uReach.z,uReach.w,d)):1.-smoothstep(uReach.x,uReach.y,d); grow*=smoothstep(.7,1.4,d); if(grow<=.02) return;
  vec4 n0=textureLod(uNo,w*.021,0.); float lat=latAt(w.y+(n0.b-.5)*14.), air=airAt(lat,h)+(textureLod(uNo,w*.11+.3,0.).r-.5)*4.+(r1-.5)*2.5; vec2 yr=yearAt(lat); bool high=r3<needles(lat,h,n0.r), bald=!high&&fract(r2*7.3+r0)>leafed(air,yr); vec4 mt=textureLod(uMat,uv,0.); vec3 L=lightAt(w.y);
  float size=(aT.z>0.?.60:.235)*(.58+.40*r1+.42*r3*r3)*(1.-.35*smoothstep(1.4,2.6,h))*(.45+.55*grow); if(!high&&aT.z<1.) size*=.86; if(own) size=-aT.z*.13*(.45+.55*grow);
  int kind=(high?0:4)+int(r0*3.999); vec2 g=vec2((q.x-.5)/.92*(r2<.5?-1.:1.),(q.y-(aT.z>0.?.22:.05))/.92)*size;
  // it leans back as it was painted, and further under an eye that looks down on it, where a stand is as deep as it is wide
  vec3 V=normalize(uEye-b); float down=asin(clamp(V.y,0.,1.)), over=smoothstep(.75,1.25,down), lean=mix(${PITCH},down,over); if(aT.z>0.) g.y*=1.+.7*over;
  vec2 lie=uFace.xy*g.x+uFace.zw*g.y*sin(lean); vec3 p=b+vec3(lie.x,g.y*cos(lean),lie.y); p+=V*size*.55; p.y-=.01; gl_Position=uVP*vec4(p,1.);
  vUV=bald?vec2((float(kind-4)+(aT.z>0.?4.:0.)+q.x)/${KINDS}.,(q.y+2.)/${ROWS}.):vec2((float(kind)+q.x)/${KINDS}.,(q.y+(aT.z>0.?1.:0.))/${ROWS}.);
  vec3 leaf=al.rgb*al.rgb; float lum=dot(leaf,vec3(.3,.6,.1)), lush=smoothstep(.9,2.2,leaf.g/max(leaf.r,.004)); leaf=high?mix(leaf,vec3(.030,.050,.022),smoothstep(.055,.10,lum))*vec3(.86,.96,1.):mix(leaves(air,yr,r2,own?.8:lush),leaf,turned(air,yr)>.2||lum>.09?0.:.35); if(own) leaf=mix(leaf,r0<.5?vec3(.62,.40,.47):vec3(.62,.58,.55),max(-yr.y,0.)*smoothstep(3.,8.,air)*smoothstep(19.,12.,air)*step(r1,.75)*float(!high)*.8); // gardens blossom in spring
  vC=leaf*(.78+.5*r1); vS=vec4(L,smoothstep(.12,.7,mt.g)*smoothstep(1.5,-3.,air)*(bald?.22:.9)); vF=firelight(uv)*.7; float cs=cloudShade(w); vL.x=textureLod(uSh,uv,0.).r*cs; vL.y=textureLod(uAO,uv,0.).r; vL.z=max(dot(-V,L),0.); vL.w=r2<.5?-1.:1.;
  vec3 a0=haze(vec3(0.),b), a1=haze(vec3(1.),b); float mi=mist(b,uv); vec3 mc=uAmb*1.15+uSunCol*.30*cs; vM=(a1-a0)*(1.-mi); vA=a0+mc*mi*(a1-a0); if(uLens>.001){ vM*=mix(1.,.34,uLens); vC=mix(vC,dot(vC,vec3(.3,.55,.15))*vec3(.8,.95,1.15),uLens); } }`
const TREE_FS =
  S.COMMON +
  `
uniform sampler2D uPortN,uPortC; uniform vec4 uFace; /* which way is right, and which way is on, over the ground */ in vec2 vUV; flat in vec3 vC; flat in vec4 vL; flat in vec3 vA,vM,vF; flat in vec4 vS; out vec4 o;
void main(){ vec4 t=texture(uPortN,vUV); bool bald=vUV.y>${((ROWS - 1) / ROWS).toFixed(4)}; float a=bald?clamp(t.a*1.15-.06,0.,1.):clamp((t.a-.42)/max(fwidth(t.a),.0001)+.5,0.,1.); if(a<.1) discard; vec4 c=texture(uPortC,vUV)/max(t.a,.05); vec3 N=normalize(t.rgb/max(t.a,.05)*2.-1.); N.x*=vL.w; N.xz=uFace.xy*N.x-uFace.zw*N.z;
  float nl=max(dot(N,vS.xyz)*.82+.18,0.), ao=c.g*vL.y; vec3 alb=mix(mix(vec3(dot(vC,vec3(.3,.6,.1))),vC,.86)*c.r*2.*1.8,mix(vec3(.10,.075,.055),vec3(.052,.041,.034),float(bald)),c.b); float laden=vS.w*smoothstep(.10,.62,N.y+(c.g-.5)*.7+(c.r-.5)*.5)*(1.-.45*c.b); alb=mix(alb,SNOW*(.75+.4*c.r),laden);
  vec3 l=alb*(uSunCol*nl*vL.x*mix(.35,1.,c.g)+mix(uHorizon*.60+uAmb*.45,uAmb*1.25,N.y*.5+.5)*ao*1.1)+alb*vec3(1.5,1.6,.5)*(1.-laden)*uSunCol*vL.x*pow(vL.z,3.)*c.g*.8+(alb*1.3+.01)*vF*c.g;
  o=vec4(l*vM+vA,a); }`

type Box = Pick<Land, 'x0' | 'z0' | 'size'>

/** Where people built: houses, the ground round them so that no tree hides them, fields and roads. */
export function* clearing(plan: TownPlan, land: Box, n: number): Steps<Uint8Array> {
  const out = new Uint8Array(n * n),
    k = n / land.size
  /** Everything within `r` of a line. */
  const line = (ax: number, az: number, bx: number, bz: number, r: number): void => {
    const x0 = (ax - land.x0) * k,
      z0 = (az - land.z0) * k,
      dx = (bx - ax) * k,
      dz = (bz - az) * k,
      rr = r * k + 0.5,
      ll = dx * dx + dz * dz || 1
    for (let j = max(0, floor(min(z0, z0 + dz) - rr)); j <= min(n - 1, max(z0, z0 + dz) + rr); j++)
      for (let i = max(0, floor(min(x0, x0 + dx) - rr)); i <= min(n - 1, max(x0, x0 + dx) + rr); i++) {
        const px = i + 0.5 - x0,
          pz = j + 0.5 - z0,
          t = max(0, min(1, (px * dx + pz * dz) / ll))
        if (hypot(px - dx * t, pz - dz * t) <= rr) out[j * n + i] = 255
      }
  }
  for (const [i, p] of plan.places.entries()) {
    if (i % 64 === 63) yield
    const c = p.corners
    if (!c) {
      // no tree stands before a building, from whichever side it is seen
      line(p.x, p.z, p.x, p.z, 0.27 * p.size)
      continue
    }
    const m = c.length / 2
    for (let i = 0; i < m; i++) line((c[i * 2] + p.x) / 2, (c[i * 2 + 1] + p.z) / 2, (c[((i + 1) % m) * 2] + p.x) / 2, (c[((i + 1) % m) * 2 + 1] + p.z) / 2, 0.09)
  }
  for (const { path, width } of plan.roads) {
    for (let i = 2; i < path.length; i += 2) line(path[i - 2], path[i - 1], path[i], path[i + 1], width / 2 + 0.02)
    yield
  }
  return out
}

/** Near trees while they are more than a few pixels tall, then stands, then the ground alone: where each hands over to the next. */
function reach({ px }: View, { small }: Gl): [near: number, trees: number, far: number, stands: number] {
  const a = min(24, 0.23 / (px * (small ? 20 : 13))),
    b = min(60, 0.23 / (px * (small ? 8 : 6)))
  return [a * 0.82, a, b * 0.72, b]
}

export class Forest implements Standing {
  readonly programs: readonly Source[] = [
    ['portrait', PORTRAIT_VS, PORTRAIT_FS],
    ['tree', TREE_VS, TREE_FS],
  ]
  dirty = false
  /** Tiles drawn in the last frame, of 256 trees each. */
  tiles = 0
  private portraits: [WebGLTexture, WebGLTexture] | null = null
  private mesh: { vao: WebGLVertexArrayObject; tiles: WebGLBuffer } | null = null
  /** Whether any wood stands in each square of a coarse grid over the land. */
  private woods: { n: number; has: Uint8Array } | null = null
  private plan: TownPlan | null = null
  private clear: WebGLTexture | null = null
  private held: { gl: Gl; land: Land } | null = null
  private work: Steps | null = null
  /** The plan and the box that `clear` was made for. */
  private made = ''
  private plans = 0
  private readonly wake?: () => void

  /** With `wake`, new clearings are cut a few milliseconds at a time, and `wake` is called when they show. */
  constructor(wake?: () => void) {
    this.wake = wake
  }

  /** Make room for what people built, and plant the trees of its gardens. */
  around(plan: TownPlan): void {
    this.plan = plan
    this.plans++
    if (this.held) this.make()
  }

  /** Keep the roads clear where they run on this land, which is not quite where they were planned. */
  along(roads: TownPlan['roads'] | null): void {
    if (!roads || !this.plan || roads === this.plan.roads) return
    this.around({ ...this.plan, roads })
  }

  /** Where trees hide the ground, and where they were cleared. */
  shade(view: View, gl: Gl): Uniforms {
    const [, , , b] = reach(view, gl)
    return { uTree: this.portraits && view.eye[1] <= b + 6 ? [b * 0.6, b] : [0, 0], uClear: this.clear! }
  }

  *ready(gl: Gl): Steps {
    if (this.portraits) return
    const portraits = yield* this.paint(gl)
    const g = gl.gl,
      vao = g.createVertexArray(),
      tiles = g.createBuffer()
    g.bindVertexArray(vao)
    g.bindBuffer(g.ARRAY_BUFFER, tiles)
    g.enableVertexAttribArray(0)
    g.vertexAttribPointer(0, 3, g.FLOAT, false, 0, 0)
    g.vertexAttribDivisor(0, 1)
    g.bindVertexArray(null)
    this.mesh = { vao, tiles }
    this.portraits = portraits
  }

  settle(gl: Gl, land: Land): void {
    whole(this.ready(gl))
    // cited ground, a little widened, because covers wander at their edges
    const n = 128,
      has = new Uint8Array(n * n),
      { cn, cover } = land
    for (let y = 0; y < cn; y++) {
      for (let x = 0; x < cn; x++) {
        if (cover[(y * cn + x) * 4] < 12) continue
        const i = floor((x / cn) * n),
          j = floor((y / cn) * n)
        for (let v = max(0, j - 2); v <= min(n - 1, j + 2); v++) for (let u = max(0, i - 2); u <= min(n - 1, i + 2); u++) has[v * n + u] = 1
      }
    }
    this.woods = { n, has }
    this.held = { gl, land }
    this.dirty = true
    // a frame may be drawn before the clearings are cut: until then no wood is cleared
    if (!this.clear) this.keep(new Uint8Array(1), 1)
    this.make()
  }

  private make(): void {
    const { land } = this.held!,
      { wake } = this,
      made = [this.plans, land.x0, land.z0, land.size].join()
    // a finer land in the same box keeps its clearings
    if (made === this.made) return
    this.made = made
    const work = (this.work = this.cut())
    if (!wake) return whole(work)
    void spread(work, () => work === this.work).then(() => {
      if (work === this.work) wake()
    })
  }

  /** The map of cleared ground: 255 where no tree of the forest may stand. */
  private *cut(): Steps {
    const { gl, land } = this.held!,
      g = gl.gl,
      n = this.plan ? CLEAR : 1
    const bytes = this.plan ? yield* clearing(this.plan, land, n) : new Uint8Array(1)
    g.deleteTexture(this.clear)
    this.keep(bytes, n)
    this.dirty = true
  }
  private keep(bytes: Uint8Array, n: number): void {
    this.clear = this.held!.gl.image(n, n, bytes, { channels: 1, mips: false })
  }

  /** Every portrait, drawn large and brought down smooth: normals and openings, then tints. */
  private *paint(gl: Gl): Steps<[WebGLTexture, WebGLTexture]> {
    const g = gl.gl,
      cell = gl.small ? CELL_SMALL : CELL,
      w = KINDS * cell,
      h = ROWS * cell,
      singles: Leaf[][] = [],
      leaves: Float32Array[] = []
    for (let i = 0; i < KINDS * ROWS; i++) {
      // stands are gathered from the four single trees that came before them
      const k = i % KINDS,
        m =
          i < KINDS
            ? MODELS[k]()
            : i < 2 * KINDS
              ? yield* stand(singles, k, k < 4 ? 0 : 4)
              : k < 4
                ? BARE[k]()
                : yield* stand(singles, k + KINDS, KINDS)
      if (i < KINDS || (i >= 2 * KINDS && k < 4)) singles.push(m)
      yield
      const f = new Float32Array(m.length * 11)
      for (let k = 0; k < m.length; k++) {
        f.set(m[k], k * 11)
        f[k * 11 + 10] = i
        if (k % 8192 === 8191) yield
      }
      leaves.push(f)
      yield
    }
    const vao = g.createVertexArray(),
      buffer = g.createBuffer(),
      bytes = leaves.reduce((sum, f) => sum + f.byteLength, 0)
    g.bindVertexArray(vao)
    g.bindBuffer(g.ARRAY_BUFFER, buffer)
    g.bufferData(g.ARRAY_BUFFER, bytes, g.STATIC_DRAW)
    let at = 0
    for (const f of leaves) {
      g.bufferSubData(g.ARRAY_BUFFER, at, f)
      at += f.byteLength
    }
    ;[4, 4, 3].forEach((size, i) => {
      g.enableVertexAttribArray(i)
      g.vertexAttribPointer(i, size, g.FLOAT, false, 44, [0, 16, 32][i])
      g.vertexAttribDivisor(i, 1)
    })
    const textures = [0, 1].map(() => gl.target(w, h, g.RGBA8, null, true)),
      depth = g.createRenderbuffer(),
      all2 = g.createFramebuffer()
    g.bindFramebuffer(g.FRAMEBUFFER, all2)
    textures.forEach((t, i) => g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0 + i, g.TEXTURE_2D, t.t, 0))
    g.bindRenderbuffer(g.RENDERBUFFER, depth)
    g.renderbufferStorageMultisample(g.RENDERBUFFER, 0, g.DEPTH_COMPONENT24, w, h)
    g.framebufferRenderbuffer(g.FRAMEBUFFER, g.DEPTH_ATTACHMENT, g.RENDERBUFFER, depth)
    g.drawBuffers([g.COLOR_ATTACHMENT0, g.COLOR_ATTACHMENT1])
    g.viewport(0, 0, w, h)
    g.disable(g.BLEND)
    g.enable(g.DEPTH_TEST)
    g.depthFunc(g.LEQUAL)
    g.depthMask(true)
    g.clearColor(0, 0, 0, 0)
    g.clear(g.COLOR_BUFFER_BIT | g.DEPTH_BUFFER_BIT)
    gl.use('portrait', { uLean: [cos(PITCH), sin(PITCH)] })
    g.bindVertexArray(vao)
    g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, bytes / 44)
    g.disable(g.DEPTH_TEST)
    g.bindVertexArray(null)
    g.deleteVertexArray(vao)
    g.deleteBuffer(buffer)
    g.deleteRenderbuffer(depth)
    g.deleteFramebuffer(all2)
    return textures.map((t) => {
      g.deleteFramebuffer(t.f)
      g.bindTexture(g.TEXTURE_2D, t.t)
      gl.sampling(true)
      return t.t
    }) as [WebGLTexture, WebGLTexture]
  }

  draw(frame: Frame): void {
    const { view } = frame,
      g = frame.gl.gl,
      [near, a, far, b] = reach(view, frame.gl)
    const tiles = [...this.fit(frame, 0, 0, a), ...this.fit(frame, 1, near, b)]
    this.tiles = tiles.length / 3
    const yards: number[] = [],
      own = this.plan?.trees ?? [],
      { eye } = view
    if (eye[1] < a + 6)
      for (let i = 0; i < own.length; i += 3)
        if (hypot(own[i] - eye[0], own[i + 1] - eye[2], eye[1]) < a + 2 && (own[i] - eye[0]) * view.forward[0] + (own[i + 1] - eye[2]) * view.forward[2] > 0) yards.push(own[i], own[i + 1], -own[i + 2])
    if (!(tiles.length || yards.length) || !this.portraits || !this.mesh || view.eye[1] > b + 6) {
      this.tiles = 0
      return
    }
    const { right, forward } = view,
      on = hypot(forward[0], forward[2]) || 1,
      uFace = [right[0], right[2], forward[0] / on, forward[2] / on]
    frame.gl.use('tree', { ...frame.uniforms, uReach: [near, a, far, b], uPortN: this.portraits[0], uPortC: this.portraits[1], uClear: this.clear!, uFace })
    g.bindVertexArray(this.mesh.vao)
    g.bindBuffer(g.ARRAY_BUFFER, this.mesh.tiles)
    g.bufferData(g.ARRAY_BUFFER, new Float32Array(tiles), g.DYNAMIC_DRAW)
    // the edges of leaves go into the picture's own samples, and its alpha fills: there is no sea to pour in front of a tree
    g.enable(g.SAMPLE_ALPHA_TO_COVERAGE)
    g.enable(g.BLEND)
    g.blendFuncSeparate(g.ONE, g.ZERO, g.ONE_MINUS_DST_ALPHA, g.ONE)
    if (tiles.length) g.drawArraysInstanced(g.TRIANGLES, 0, SIDE * SIDE * 6, tiles.length / 3)
    if (yards.length) {
      g.bufferData(g.ARRAY_BUFFER, new Float32Array(yards), g.DYNAMIC_DRAW)
      g.drawArraysInstanced(g.TRIANGLES, 0, 6, yards.length / 3)
    }
    g.disable(g.BLEND)
    g.disable(g.SAMPLE_ALPHA_TO_COVERAGE)
    g.bindVertexArray(null)
  }

  /** The tiles of one level in view between two distances, nearest first. */
  private fit({ view, land, ground }: Frame, level: number, from: number, to: number): number[] {
    const { eye, matrix: m } = view,
      { x0, z0, size } = land,
      side = SIDE * SPACE * (level ? 3 : 1),
      { n, has } = this.woods!
    const flat = sqrt(max(0, to * to - max(0, eye[1] - 3) ** 2)),
      found: [number, number, number][] = []
    for (let j = floor((max(z0, eye[2] - flat)) / side); j * side < min(z0 + size, eye[2] + flat); j++) {
      for (let i = floor(max(x0, eye[0] - flat) / side); i * side < min(x0 + size, eye[0] + flat); i++) {
        const x = i * side,
          z = j * side
        let wood = 0
        for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]]) {
          const p = floor(((x + u * side - x0) / size) * n),
            q = floor(((z + v * side - z0) / size) * n)
          if (p >= 0 && q >= 0 && p < n && q < n) wood |= has[q * n + p]
        }
        if (!wood) continue
        const cx = x + side / 2,
          cz = z + side / 2,
          y = ground(cx, cz),
          r = side * 0.72 + 1.2,
          far = hypot(cx - eye[0], y - eye[1], cz - eye[2])
        if (far - r > to || far + r < from) continue
        let out = false
        for (const [row, s] of [[0, 1], [0, -1], [1, 1], [1, -1]]) {
          const p = [0, 4, 8, 12].map((c) => m[c + 3] + s * m[c + row])
          if (p[0] * cx + p[1] * y + p[2] * cz + p[3] < -r * hypot(p[0], p[1], p[2])) out = true
        }
        if (!out) found.push([x, z, far])
      }
    }
    return found.sort((p, q) => p[2] - q[2]).flatMap(([x, z]) => [x, z, level])
  }
}
