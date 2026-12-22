// Tiling noise the land's shaders sample: cloudy and cellular values, and their gradients.
// Built once on the page, so nothing has to be downloaded for it.

export interface Noise {
  n: number
  /** r and g: two cloudy fields, b: cells, a: fine grain. */
  value: Uint8Array
  /** Slopes of the grain (rg) and of the cells (ba), centred on one half. */
  grad: Uint8Array
}

/** An even hash of three integers, in [0, 1). */
function hash(x: number, y: number, s: number): number {
  let v = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(s, 982451653)) | 0
  v = Math.imul(v ^ (v >>> 13), 1274126177)
  return ((v ^ (v >>> 16)) >>> 0) / 4294967296
}

/** Rescale to a mean of one half and a known spread, so a threshold means the same in every field. */
function level(o: Float32Array): Float32Array {
  let mean = 0,
    spread = 0
  for (const x of o) mean += x
  mean /= o.length
  for (const x of o) spread += (x - mean) ** 2
  const k = 0.19 / Math.sqrt(spread / o.length)
  for (let i = 0; i < o.length; i++) o[i] = Math.min(1, Math.max(0, 0.5 + (o[i] - mean) * k))
  return o
}

/** Octaves of smooth value noise that repeat every `n` texels. */
function fbm(n: number, seed: number, first: number, octaves: number): Float32Array {
  const o = new Float32Array(n * n)
  let amp = 1,
    total = 0
  for (let k = 0, f = first; k < octaves && f <= n / 2; k++, f *= 2) {
    const lat = new Float32Array(f * f)
    for (let y = 0; y < f; y++) for (let x = 0; x < f; x++) lat[y * f + x] = hash(x, y, seed + k)
    const lo = new Int32Array(n),
      hi = new Int32Array(n),
      w = new Float32Array(n)
    for (let x = 0; x < n; x++) {
      const u = (x * f) / n,
        i = Math.floor(u),
        t = u - i
      lo[x] = i
      hi[x] = (i + 1) % f
      w[x] = t * t * t * (t * (t * 6 - 15) + 10)
    }
    for (let y = 0; y < n; y++) {
      const a = lo[y] * f,
        b = hi[y] * f,
        v = w[y]
      for (let x = 0; x < n; x++) {
        const i = lo[x],
          j = hi[x],
          u = w[x]
        const p = lat[a + i] + (lat[a + j] - lat[a + i]) * u
        const q = lat[b + i] + (lat[b + j] - lat[b + i]) * u
        o[y * n + x] += amp * (p + (q - p) * v)
      }
    }
    total += amp
    amp *= 0.52
  }
  for (let i = 0; i < o.length; i++) o[i] /= total
  return level(o)
}

/** Rounded cells: one at each centre, falling to zero between them. */
function cells(n: number, seed: number, f: number): Float32Array {
  const o = new Float32Array(n * n)
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = (x * f) / n,
        v = (y * f) / n,
        i = Math.floor(u),
        j = Math.floor(v)
      let near = 9
      for (let b = -1; b <= 1; b++) {
        for (let a = -1; a <= 1; a++) {
          const cx = (i + a + f) % f,
            cy = (j + b + f) % f
          const dx = i + a + hash(cx, cy, seed) - u,
            dy = j + b + hash(cx, cy, seed + 1) - v
          near = Math.min(near, dx * dx + dy * dy)
        }
      }
      o[y * n + x] = Math.max(0, 1 - near * 1.15)
    }
  }
  return o
}

export function makeNoise(n = 512): Noise {
  const a = fbm(n, 11, 4, 7),
    b = fbm(n, 47, 6, 6),
    c = cells(n, 5, 40),
    g = fbm(n, 91, 32, 4)
  const value = new Uint8Array(n * n * 4),
    grad = new Uint8Array(n * n * 4)
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)))
  const wrap = (i: number) => (i + n) % n
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x,
        o = i * 4
      const l = y * n + wrap(x - 1),
        r = y * n + wrap(x + 1)
      const u = wrap(y - 1) * n + x,
        d = wrap(y + 1) * n + x
      value[o] = byte(a[i])
      value[o + 1] = byte(b[i])
      value[o + 2] = byte(c[i])
      value[o + 3] = byte(g[i])
      grad[o] = byte(0.5 + (g[r] - g[l]) * 1.6)
      grad[o + 1] = byte(0.5 + (g[d] - g[u]) * 1.6)
      grad[o + 2] = byte(0.5 + (c[r] - c[l]) * 1.5)
      grad[o + 3] = byte(0.5 + (c[d] - c[u]) * 1.5)
    }
  }
  return { n, value, grad }
}
