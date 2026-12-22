// A WebGL2 context that draws nothing and counts what it is asked to draw. It lets a test say how
// much work a frame is, on a machine with no graphics at all.

/** Bytes to a pixel, by the names the land uses. */
const BYTES: Record<string, number> = {
  RGBA8: 4, RGB8: 3, RG8: 2, R8: 1, R32F: 4, RGBA16F: 8, R11F_G11F_B10F: 4, DEPTH_COMPONENT24: 4,
}
const KINDS: Record<string, string> = {
  float: 'FLOAT', int: 'INT', vec2: 'FLOAT_VEC2', vec3: 'FLOAT_VEC3', vec4: 'FLOAT_VEC4', mat4: 'FLOAT_MAT4', sampler2D: 'SAMPLER_2D',
}

export interface Work {
  draws: number
  triangles: number
  /** Pixels of every full-screen pass and of the ground, samples not counted. */
  pixels: number
}
interface Made {
  bytes?: number
  /** Room for smaller copies is counted already. */
  copies?: boolean
  source?: string
  uniforms?: { name: string; type: number; size: number }[]
}

export class CountingGl {
  readonly context: WebGL2RenderingContext
  work: Work = { draws: 0, triangles: 0, pixels: 0 }
  /** The most bytes ever held at once. */
  peak = 0
  private readonly held = new Set<Made>()

  constructor(width: number, height: number) {
    // each constant is a number of its own, looked up by name
    const names: string[] = [],
      byName = new Map<string, number>()
    const constant = (name: string) => {
      if (!byName.has(name)) byName.set(name, names.push(name) + 9)
      return byName.get(name)!
    }
    const size = (format: number, w: number, h: number) => (BYTES[names[format - 10]!] ?? 4) * w * h
    let texture: Made | null = null,
      buffer: Made | null = null,
      area = 0
    const count = (triangles: number) => {
      this.peak = Math.max(this.peak, this.bytes)
      this.work.draws++
      this.work.triangles += triangles
      this.work.pixels += area
    }
    const make = (): Made => {
      const made: Made = {}
      this.held.add(made)
      return made
    }
    const calls: Record<string, (...a: any[]) => unknown> = {
      getExtension: () => ({ loseContext() {} }),
      getInternalformatParameter: () => [4],
      getProgramParameter: (p: Made, what: number) => (names[what - 10] === 'LINK_STATUS' ? true : p.uniforms!.length),
      getActiveUniform: (p: Made, i: number) => p.uniforms![i],
      getUniformLocation: (_p: Made, name: string) => ({ name }),
      createTexture: make,
      createRenderbuffer: make,
      createFramebuffer: () => ({}),
      createBuffer: () => ({}),
      createVertexArray: () => ({}),
      createShader: () => ({}),
      createProgram: () => ({ source: '' }),
      deleteTexture: (t: Made) => this.held.delete(t),
      deleteRenderbuffer: (b: Made) => this.held.delete(b),
      bindTexture: (_: number, t: Made) => (texture = t),
      bindRenderbuffer: (_: number, b: Made) => (buffer = b),
      shaderSource: (s: Made, source: string) => (s.source = source),
      attachShader: (p: Made, s: Made) => (p.source += s.source! + '\n'),
      linkProgram: (p: Made) => {
        p.uniforms = []
        const seen = new Set<string>()
        for (const [, type, list] of p.source!.matchAll(/uniform\s+(\w+)\s+([^;]+);/g)) {
          for (const name of list!.split(',').map((n) => n.trim())) {
            const uses = p.source!.match(new RegExp(`\\b${name}\\b`, 'g'))!.length
            if (uses < 2 || seen.has(name)) continue
            seen.add(name)
            p.uniforms.push({ name, type: constant(KINDS[type!]!), size: 1 })
          }
        }
      },
      // whatever is read back is half bright: a land worked out here is dry from edge to edge, the most there can be to draw
      readPixels: (_x: number, _y: number, _w: number, _h: number, _f: number, _t: number, into: Uint8Array | number) => {
        if (typeof into !== 'number') into.fill(128)
      },
      getBufferSubData: (_t: number, _at: number, into: Uint8Array) => into.fill(128),
      viewport: (_x: number, _y: number, w: number, h: number) => (area = w * h),
      texImage2D: (_t: number, _l: number, format: number, w: number, h: number) =>
        Object.assign(texture!, { bytes: size(format, w, h), copies: false }),
      texStorage2D: (_t: number, levels: number, format: number, w: number, h: number) =>
        Object.assign(texture!, { bytes: size(format, w, h) * (levels > 1 ? 4 / 3 : 1), copies: levels > 1 }),
      generateMipmap: () => {
        if (!texture!.copies) texture!.bytes! *= 4 / 3
        texture!.copies = true
      },
      renderbufferStorageMultisample: (_t: number, samples: number, format: number, w: number, h: number) =>
        (buffer!.bytes = size(format, w, h) * Math.max(1, samples)),
      drawArrays: (_m: number, _f: number, n: number) => count(n / 3),
      drawArraysInstanced: (_m: number, _f: number, n: number, times: number) => {
        // sprites cover a small part of the page
        const page = area
        area = 0
        count((n - 2) * times)
        area = page
      },
      drawElementsInstanced: (_m: number, n: number, _t: number, _o: number, times: number) => count((n / 3) * times),
    }
    this.context = new Proxy({} as WebGL2RenderingContext, {
      get: (_, name) => {
        if (typeof name !== 'string') return undefined
        if (name === 'drawingBufferWidth') return width
        if (name === 'drawingBufferHeight') return height
        if (/^[A-Z][A-Z0-9_]*$/.test(name)) return constant(name)
        return calls[name] ?? (() => undefined)
      },
    })
  }

  /** The work of everything `draw` asks for. */
  measure(draw: () => void): Work {
    this.work = { draws: 0, triangles: 0, pixels: 0 }
    draw()
    return this.work
  }
  /** Bytes of texture and buffer now held, the page's own canvas left out. */
  get bytes(): number {
    let sum = 0
    for (const made of this.held) sum += made.bytes ?? 0
    return sum
  }
}

/** Texture reads one run of a shader's `main` can make, following the functions it calls. A loop counts once. */
export function textureReads(source: string): number {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''),
    bodies = new Map<string, string>()
  for (const m of code.matchAll(/\b(?:void|float|vec[234]|mat[234]|int)\s+(\w+)\s*\([^()]*\)\s*\{/g)) {
    let depth = 1,
      end = m.index + m[0].length
    const start = end
    while (depth) depth += { '{': 1, '}': -1 }[code[end++]!] ?? 0
    bodies.set(m[1]!, code.slice(start, end))
  }
  const reads = (name: string): number => {
    if (name === 'texture' || name === 'texelFetch') return 1
    const body = bodies.get(name)
    if (!body) return 0
    let sum = 0
    for (const m of body.matchAll(/\b(\w+)\s*\(/g)) sum += reads(m[1]!)
    return sum
  }
  return reads('main')
}
