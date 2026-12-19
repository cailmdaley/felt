import * as THREE from 'three'
import type { MapTextures } from '../types.js'

function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hexVerts(S: number, r: number): Array<[number, number]> {
  return Array.from({ length: 6 }, (_, k) => [
    S * (0.5 + r * Math.cos((k * Math.PI) / 3)),
    S * (0.5 - r * Math.sin((k * Math.PI) / 3)),
  ])
}

function strokeHexBevel(
  ctx: CanvasRenderingContext2D,
  S: number,
  lightA = 0.36,
  darkA = 0.22,
  r = 0.472,
  lw = 2.2,
): void {
  const v = hexVerts(S, r)
  ctx.lineWidth = lw
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let k = 0; k < 6; k++) {
    const a = v[k]
    const b = v[(k + 1) % 6]
    const sunlit = k >= 3
    ctx.beginPath()
    ctx.moveTo(a[0], a[1])
    ctx.lineTo(b[0], b[1])
    ctx.strokeStyle = sunlit ? `rgba(255,253,242,${lightA})` : `rgba(38,54,50,${darkA})`
    ctx.stroke()
  }
  const outer = hexVerts(S, 0.492)
  ctx.beginPath()
  outer.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])))
  ctx.closePath()
  ctx.lineWidth = 1.2
  ctx.strokeStyle = 'rgba(36,52,48,.16)'
  ctx.stroke()
}

function makeCanvasTex(
  renderer: THREE.WebGLRenderer,
  S: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  opts: { w?: number; h?: number; nearest?: boolean; repeat?: [number, number] } = {},
): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = opts.w || S
  c.height = opts.h || S
  const ctx = c.getContext('2d')!
  draw(ctx, c.width, c.height)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = opts.nearest ? THREE.NearestFilter : THREE.LinearFilter
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
  if (opts.repeat) {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping
    tex.repeat.set(opts.repeat[0], opts.repeat[1])
  }
  return tex
}

export function buildMapTextures(renderer: THREE.WebGLRenderer): MapTextures {
  const T_MAP: MapTextures = {}
  const inHex = (x: number, y: number, S: number, r = 0.43): boolean => Math.hypot(x - S / 2, y - S / 2) < S * r
  for (const [role, seed, base, tufts, dappleA] of [
    ['land', 101, '#f2f4ed', 14, 0.26],
    ['meadow', 202, '#f6f6ec', 24, 0.32],
    ['valley', 303, '#eef4ee', 18, 0.28],
  ] as const) {
    T_MAP[role] = makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(seed)
      ctx.fillStyle = base
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 24; i++) {
        const x = rnd() * S
        const y = rnd() * S
        const rx = 6 + rnd() * 13
        const ry = 4 + rnd() * 9
        ctx.fillStyle = rnd() > 0.48 ? `rgba(255,254,238,${dappleA})` : `rgba(162,184,154,${dappleA * 0.85})`
        ctx.beginPath()
        ctx.ellipse(x, y, rx, ry, rnd() * Math.PI, 0, Math.PI * 2)
        ctx.fill()
      }
      for (let i = 0; i < 220; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,246,.22)' : 'rgba(132,156,128,.16)'
        ctx.fillRect(x, y, 2, 2)
      }
      for (let i = 0; i < tufts; i++) {
        const x = S * 0.14 + rnd() * S * 0.72
        const y = S * 0.14 + rnd() * S * 0.72
        if (!inHex(x, y, S, 0.41)) continue
        ctx.strokeStyle = 'rgba(104,132,98,.34)'
        ctx.lineWidth = 1.35
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.moveTo(x - 2.2, y - 2.5)
        ctx.lineTo(x, y + 1)
        ctx.lineTo(x + 2.4, y - 2.2)
        ctx.stroke()
        ctx.strokeStyle = 'rgba(255,255,232,.40)'
        ctx.lineWidth = 1.0
        ctx.beginPath()
        ctx.moveTo(x, y + 1)
        ctx.lineTo(x + 0.4, y - 3.4)
        ctx.stroke()
      }
      strokeHexBevel(ctx, S, 0.36, 0.2)
    })
  }

  T_MAP.highland = makeCanvasTex(renderer, 128, (ctx, S) => {
    const rnd = prng(404)
    ctx.fillStyle = '#f1f2ec'
    ctx.fillRect(0, 0, S, S)
    for (let i = 0; i < 7; i++) {
      const y = 10 + i * 17 + rnd() * 5
      ctx.fillStyle = i % 2 ? 'rgba(255,254,244,.26)' : 'rgba(176,184,172,.22)'
      ctx.fillRect(0, y, S, 5 + rnd() * 5)
    }
    for (let i = 0; i < 190; i++) {
      const x = Math.floor(rnd() * S)
      const y = Math.floor(rnd() * S)
      const sz = rnd() > 0.8 ? 2 : 1.5
      ctx.fillStyle = rnd() > 0.48 ? 'rgba(255,255,248,.32)' : 'rgba(118,128,118,.25)'
      ctx.fillRect(x, y, sz, sz)
    }
    strokeHexBevel(ctx, S, 0.42, 0.26)
  })

  T_MAP.alpine = makeCanvasTex(renderer, 128, (ctx, S) => {
    const rnd = prng(505)
    ctx.fillStyle = '#f1f2ef'
    ctx.fillRect(0, 0, S, S)
    const v = hexVerts(S, 0.48)
    const cx = S * 0.46
    const cy = S * 0.46
    for (let k = 0; k < 6; k++) {
      const a = v[k]
      const b = v[(k + 1) % 6]
      ctx.beginPath()
      ctx.moveTo(cx, cy)
      ctx.lineTo(a[0], a[1])
      ctx.lineTo(b[0], b[1])
      ctx.closePath()
      ctx.fillStyle = k >= 3 ? 'rgba(255,255,250,.26)' : 'rgba(148,160,166,.22)'
      ctx.fill()
    }
    for (let i = 0; i < 220; i++) {
      const x = Math.floor(rnd() * S)
      const y = Math.floor(rnd() * S)
      ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,.36)' : 'rgba(112,122,128,.26)'
      ctx.fillRect(x, y, 2, 2)
    }
    strokeHexBevel(ctx, S, 0.48, 0.3)
  })

  T_MAP.peak = makeCanvasTex(renderer, 128, (ctx, S) => {
    const rnd = prng(606)
    ctx.fillStyle = '#f7f9f7'
    ctx.fillRect(0, 0, S, S)
    const v = hexVerts(S, 0.48)
    const cx = S * 0.45
    const cy = S * 0.44
    for (let k = 0; k < 6; k++) {
      const a = v[k]
      const b = v[(k + 1) % 6]
      ctx.beginPath()
      ctx.moveTo(cx, cy)
      ctx.lineTo(a[0], a[1])
      ctx.lineTo(b[0], b[1])
      ctx.closePath()
      ctx.fillStyle = k >= 3 ? 'rgba(255,255,255,.34)' : 'rgba(164,180,192,.24)'
      ctx.fill()
    }
    for (let i = 0; i < 150; i++) {
      const x = Math.floor(rnd() * S)
      const y = Math.floor(rnd() * S)
      ctx.fillStyle = rnd() > 0.55 ? 'rgba(255,255,255,.42)' : 'rgba(145,158,168,.20)'
      ctx.fillRect(x, y, 2, 1.5)
    }
    strokeHexBevel(ctx, S, 0.52, 0.28)
  })

  T_MAP.rock = makeCanvasTex(renderer, 128, (ctx, S) => {
    const rnd = prng(707)
    ctx.fillStyle = '#edece6'
    ctx.fillRect(0, 0, S, S)
    for (let i = 0; i < 10; i++) {
      const y = i * 13 + rnd() * 3
      const h = 4 + rnd() * 5
      ctx.fillStyle = i % 2 ? 'rgba(255,253,246,.24)' : 'rgba(118,128,136,.24)'
      ctx.fillRect(0, y, S, h)
      ctx.fillStyle = 'rgba(84,94,104,.22)'
      ctx.fillRect(0, y + h, S, 1.2)
    }
    for (let i = 0; i < 200; i++) {
      const x = Math.floor(rnd() * S)
      const y = Math.floor(rnd() * S)
      ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,254,248,.24)' : 'rgba(98,108,116,.24)'
      ctx.fillRect(x, y, 2, 2)
    }
  })

  T_MAP.sand = makeCanvasTex(renderer, 128, (ctx, S) => {
    const rnd = prng(808)
    ctx.fillStyle = '#f6f3e8'
    ctx.fillRect(0, 0, S, S)
    for (let i = 0; i < 300; i++) {
      const x = Math.floor(rnd() * S)
      const y = Math.floor(rnd() * S)
      ctx.fillStyle = rnd() > 0.48 ? 'rgba(255,252,238,.36)' : 'rgba(168,150,114,.24)'
      ctx.fillRect(x, y, 2, 2)
    }
    strokeHexBevel(ctx, S, 0.34, 0.18)
  })

  T_MAP.foam = makeCanvasTex(renderer, 128, (ctx, S) => {
    const rnd = prng(909)
    ctx.fillStyle = '#f4f8f6'
    ctx.fillRect(0, 0, S, S)
    for (let i = 0; i < 180; i++) {
      const x = Math.floor(rnd() * S)
      const y = Math.floor(rnd() * S)
      ctx.fillStyle = rnd() > 0.45 ? 'rgba(255,255,255,.38)' : 'rgba(155,186,184,.22)'
      ctx.fillRect(x, y, 2, 2)
    }
  })

  T_MAP.shallow = makeCanvasTex(renderer, 128, (ctx, S) => {
    const rnd = prng(1010)
    ctx.fillStyle = '#eef6f4'
    ctx.fillRect(0, 0, S, S)
    for (let i = 0; i < 16; i++) {
      const x = rnd() * S
      const y = rnd() * S
      const len = 10 + rnd() * 18
      ctx.strokeStyle = i % 2 ? 'rgba(255,255,255,.32)' : 'rgba(130,174,178,.24)'
      ctx.lineWidth = 1.5
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(x - len / 2, y)
      ctx.quadraticCurveTo(x, y - 2.5, x + len / 2, y)
      ctx.stroke()
    }
  })

  T_MAP.sea = makeCanvasTex(
    renderer,
    256,
    (ctx, S) => {
      const rnd = prng(1111)
      ctx.fillStyle = '#f6f8f8'
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 900; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,.042)' : 'rgba(92,132,150,.036)'
        ctx.fillRect(x, y, 2, 1)
      }
      ctx.lineCap = 'round'
      for (let i = 0; i < 44; i++) {
        const x = rnd() * S
        const y = rnd() * S
        const w = 7 + rnd() * 9
        for (const ox of [-S, 0, S]) {
          for (const oy of [-S, 0, S]) {
            ctx.strokeStyle = 'rgba(255,255,255,.11)'
            ctx.lineWidth = 1.0
            ctx.beginPath()
            ctx.moveTo(x + ox - w * 0.5, y + oy)
            ctx.quadraticCurveTo(x + ox, y + oy - 1.3, x + ox + w * 0.5, y + oy)
            ctx.stroke()
            ctx.strokeStyle = 'rgba(84,124,146,.075)'
            ctx.lineWidth = 0.9
            ctx.beginPath()
            ctx.moveTo(x + ox - w * 0.42, y + oy + 1.2)
            ctx.quadraticCurveTo(x + ox, y + oy + 0.1, x + ox + w * 0.42, y + oy + 1.2)
            ctx.stroke()
          }
        }
      }
    },
    { repeat: [64, 64] },
  )

  T_MAP.laneDash = makeCanvasTex(renderer, 64, (ctx, S) => {
    ctx.clearRect(0, 0, S, S)
    const gX = ctx.createLinearGradient(0, 0, S, 0)
    gX.addColorStop(0, 'rgba(255,255,255,0)')
    gX.addColorStop(0.16, 'rgba(255,255,255,1)')
    gX.addColorStop(0.84, 'rgba(255,255,255,1)')
    gX.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = gX
    ctx.fillRect(0, 0, S, S)
    ctx.globalCompositeOperation = 'destination-in'
    const gY = ctx.createLinearGradient(0, 0, 0, S)
    gY.addColorStop(0, 'rgba(255,255,255,0)')
    gY.addColorStop(0.14, 'rgba(255,255,255,1)')
    gY.addColorStop(0.86, 'rgba(255,255,255,1)')
    gY.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = gY
    ctx.fillRect(0, 0, S, S)
  })

  T_MAP.river = makeCanvasTex(
    renderer,
    64,
    (ctx, S) => {
      const rnd = prng(1212)
      ctx.fillStyle = '#d9ecee'
      ctx.fillRect(0, 0, S, S)
      const depth = ctx.createLinearGradient(0, 0, S, 0)
      depth.addColorStop(0, 'rgba(242,252,250,.48)')
      depth.addColorStop(0.14, 'rgba(210,238,240,.22)')
      depth.addColorStop(0.38, 'rgba(92,138,152,.22)')
      depth.addColorStop(0.5, 'rgba(76,120,136,.30)')
      depth.addColorStop(0.62, 'rgba(92,138,152,.22)')
      depth.addColorStop(0.86, 'rgba(210,238,240,.22)')
      depth.addColorStop(1, 'rgba(242,252,250,.48)')
      ctx.fillStyle = depth
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 12; i++) {
        const x = 9 + rnd() * (S - 18)
        const y = rnd() * S
        const h = 11 + rnd() * 16
        const w = 1.4 + rnd() * 1.6
        ctx.fillStyle = rnd() > 0.45 ? 'rgba(240,252,252,.24)' : 'rgba(176,220,228,.20)'
        for (const oy of [-S, 0, S]) ctx.fillRect(x, y + oy, w, h)
      }
    },
    { repeat: [1, 2] },
  )

  T_MAP.lanternGlow = makeCanvasTex(renderer, 128, (ctx, S) => {
    const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2)
    g.addColorStop(0, 'rgba(255,252,228,.98)')
    g.addColorStop(0.22, 'rgba(255,224,132,.78)')
    g.addColorStop(0.52, 'rgba(255,192,82,.30)')
    g.addColorStop(1, 'rgba(255,176,60,0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, S, S)
  })

  T_MAP.beam = makeCanvasTex(
    renderer,
    64,
    (ctx, W, H) => {
      const g = ctx.createLinearGradient(0, 0, 0, H)
      g.addColorStop(0, 'rgba(255,248,214,.88)')
      g.addColorStop(0.22, 'rgba(255,226,144,.52)')
      g.addColorStop(0.58, 'rgba(255,200,96,.18)')
      g.addColorStop(1, 'rgba(255,186,72,0)')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, W, H)
    },
    { w: 64, h: 128 },
  )

  T_MAP.wall = makeCanvasTex(
    renderer,
    128,
    (ctx, S) => {
      const rnd = prng(1313)
      ctx.fillStyle = '#f6f5f0'
      ctx.fillRect(0, 0, S, S)
      for (let row = 0; row < 8; row++) {
        const y = row * 16
        ctx.fillStyle = row % 2 ? 'rgba(255,254,248,.16)' : 'rgba(155,146,128,.10)'
        ctx.fillRect(0, y, S, 15)
        ctx.fillStyle = 'rgba(116,108,94,.13)'
        ctx.fillRect(0, y + 15, S, 1)
      }
      for (let i = 0; i < 240; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,250,.18)' : 'rgba(128,120,106,.12)'
        ctx.fillRect(x, y, 2, 2)
      }
    },
    { repeat: [1, 1] },
  )

  T_MAP.roof = makeCanvasTex(
    renderer,
    128,
    (ctx, S) => {
      const rnd = prng(1414)
      ctx.fillStyle = '#f3f1ee'
      ctx.fillRect(0, 0, S, S)
      for (let row = 0; row < 10; row++) {
        const y = Math.round(row * 12.8)
        ctx.fillStyle = row % 2 ? 'rgba(255,252,246,.15)' : 'rgba(118,96,88,.14)'
        ctx.fillRect(0, y, S, 11)
        ctx.fillStyle = 'rgba(72,56,52,.22)'
        ctx.fillRect(0, y + 11, S, 1.5)
        const off = (row % 2) * 8
        for (let col = 0; col < 8; col++) {
          ctx.fillStyle = 'rgba(84,66,60,.14)'
          ctx.fillRect((col * 16 + off) % S, y, 1, 11)
        }
      }
      for (let i = 0; i < 160; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,250,244,.14)' : 'rgba(92,74,68,.12)'
        ctx.fillRect(x, y, 2, 2)
      }
    },
    { repeat: [1, 1] },
  )
  T_MAP.active = T_MAP.roof

  T_MAP.ao = makeCanvasTex(renderer, 64, (ctx, S) => {
    const g = ctx.createRadialGradient(S / 2, S / 2, S * 0.08, S / 2, S / 2, S * 0.48)
    g.addColorStop(0, 'rgba(255,255,255,.72)')
    g.addColorStop(0.45, 'rgba(255,255,255,.38)')
    g.addColorStop(0.82, 'rgba(255,255,255,.08)')
    g.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, S, S)
  })

  return T_MAP
}

export function makeHaloTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = c.height = 128
  const ctx = c.getContext('2d')!
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64)
  g.addColorStop(0, 'rgba(255,204,96,.82)')
  g.addColorStop(0.36, 'rgba(255,180,68,.42)')
  g.addColorStop(0.72, 'rgba(255,162,52,.14)')
  g.addColorStop(1, 'rgba(255,155,48,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 128, 128)
  return new THREE.CanvasTexture(c)
}

/** A beacon's sprite: a disc (working) or a diamond (asking, review), white so the state colour shows through, with a darker rim. */
export function makeBeaconTexture(shape: 'disc' | 'diamond'): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')!
  g.beginPath()
  if (shape === 'disc') g.arc(30, 34, 22, 0, Math.PI * 2)
  else {
    g.moveTo(30, 8)
    g.lineTo(56, 34)
    g.lineTo(30, 60)
    g.lineTo(4, 34)
    g.closePath()
  }
  g.fillStyle = '#ffffff'
  g.fill()
  g.lineWidth = 6
  g.strokeStyle = 'rgba(70,52,40,.9)'
  g.stroke()
  return new THREE.CanvasTexture(c)
}
