// What the ground is made of, worked out once when a land is raised and kept as maps, so that a
// frame only has to look it up: relief finer than the land was raised at, light from the sky,
// colour, and which places are rock, snow, river or bare.
import type { Gl, Target, Uniforms } from './gl.js'
import type { Land } from './raise.js'
import type { Steps } from './spread.js'
import * as S from './shaders.js'

export interface Ground {
  /** The land with its fine relief carved in: what is drawn is what things stand on. */
  land: Land
  height: WebGLTexture
  relief: WebGLTexture
  normal: WebGLTexture
  /** Openness to the sky. */
  sky: WebGLTexture
  /** Square root of the colour, and how much forest stands there. */
  colour: WebGLTexture
  /** Rock, snow, river, badland. */
  matter: WebGLTexture
}

const { min, max } = Math

/** Rows of a map worked through at a time. */
const ROWS = 96

/** Bytes a height is packed in: 24 bits from -6 to 8. Not every phone can draw into floats. */
const LOW = -6,
  SPAN = 14

export class GroundBaker {
  /** A tile of broken rock, for cliffs seen close. */
  rock: WebGLTexture | null = null
  private readonly gl: Gl
  private readonly noise: WebGLTexture
  constructor(gl: Gl, noise: WebGLTexture) {
    this.gl = gl
    this.noise = noise
    for (const [name, fs] of [
      ['relief', S.RELIEF_FS],
      ['halve', S.HALVE_FS],
      ['normal', S.NORMAL_FS],
      ['snow', S.SNOW_FS],
      ['colour', S.ALBEDO_FS],
      ['matter', S.MATTER_FS],
      ['openness', S.AO_FS],
      ['rock', S.ROCK_FS],
    ] as const) {
      gl.program([name, S.QUAD_VS, fs])
    }
  }

  /** Bakes what every land shares. */
  ready(): void {
    this.rock ??= this.keep(this.bake('rock', 512, { uNo: this.noise }), true)
  }

  /**
   * Bakes the maps of a land, a pass or some rows to a step; other things may be drawn in between.
   * `wait` lets the graphics finish before the heights are read back: then the last steps do nothing
   * but look whether they have, so it must not be run through in one go.
   */
  *make(land: Land, world: (land: Land, height: WebGLTexture) => Uniforms, wait = false): Steps<Ground> {
    const { gl } = this.gl,
      { small, soft } = this.gl,
      // carved finer than it was raised; a phone keeps a little less of it, and stands things on half
      fine = soft ? land.n : min(land.n * 2, small ? 2048 : max(2048, land.n)),
      kept = small ? (fine * 3) / 4 : fine,
      n = small ? fine / 2 : fine
    const river = this.gl.image(land.n, land.n, land.river, { channels: 1, mips: false }),
      cover = this.gl.image(land.cn, land.cn, land.cover),
      relief = this.gl.image(land.cn, land.cn, land.relief, { channels: 3 })
    yield
    const raised = yield* this.floats(land.n, land.height)
    let carved = this.bake('relief', fine, { ...world(land, raised), uRiver: river, uNo: this.noise }, gl.RGBA8, false)
    gl.deleteTexture(raised)
    yield

    const set: Uniforms = { ...world({ ...land, n: fine }, carved.t), uNo: this.noise, uRiver: river },
      bare = this.bake('normal', fine, { ...set, uAlb: this.noise, uCanopy: 0 })
    this.filter(bare.t)
    yield
    const covers: Uniforms = { ...set, uN: bare.t, uC1: cover, uC2: relief },
      lain = this.bake('snow', small ? fine / 2 : kept, covers, gl.R8, false)
    yield
    const made: Uniforms = { ...covers, uSnow: lain.t },
      colour = this.keep(this.bake('colour', kept, made))
    yield
    const matter = this.keep(this.bake('matter', small ? fine / 2 : kept, made))
    // let go before the next is made: this is when the most memory is held
    this.gl.drop(bare)
    this.gl.drop(lain)
    yield
    const normal = this.keep(this.bake('normal', kept, { ...set, uWorld: [land.x0, land.z0, land.size, kept], uAlb: colour, uCanopy: 0.055 }, gl.RG8))
    gl.deleteTexture(river)
    gl.deleteTexture(cover)

    // read the heights and rivers back, so that things stand on the ground you see, and beside its water
    if (n < fine) {
      const half = this.bake('halve', n, set, gl.RGBA8, false)
      this.gl.drop(carved)
      carved = half
    }
    const bytes = yield* this.read(carved, n, wait),
      height = new Float32Array(n * n),
      water = new Uint8Array(n * n)
    this.gl.drop(carved)
    for (let y = 0; y < n; y++) {
      for (let i = y * n, k = i * 4, end = i + n; i < end; i++, k += 4) {
        height[i] = ((bytes[k] * 65536 + bytes[k + 1] * 256 + bytes[k + 2]) / 16777215) * SPAN + LOW
        water[i] = bytes[k + 3]
      }
      if (y % ROWS === ROWS - 1) yield
    }
    const shown: Land = { ...land, n, height, river: water },
      heights = yield* this.floats(n, height),
      sky = this.keep(this.bake('openness', soft ? 384 : small ? 768 : 1536, world(shown, heights), gl.R8))
    return { land: shown, height: heights, relief, normal, sky, colour, matter }
  }

  /** What was drawn, as bytes. */
  private *read(from: Target, n: number, wait: boolean): Steps<Uint8Array> {
    const { gl } = this.gl,
      bytes = new Uint8Array(n * n * 4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, from.f)
    if (!wait) {
      gl.readPixels(0, 0, n, n, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
      return bytes
    }
    const held = gl.createBuffer()
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, held)
    gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes.length, gl.STREAM_READ)
    gl.readPixels(0, 0, n, n, gl.RGBA, gl.UNSIGNED_BYTE, 0)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    const drawn = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    gl.flush()
    do yield
    while (drawn && gl.clientWaitSync(drawn, 0, 0) === gl.TIMEOUT_EXPIRED)
    gl.deleteSync(drawn)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, held)
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, bytes)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    gl.deleteBuffer(held)
    yield
    return bytes
  }

  drop(g: Ground): void {
    for (const t of [g.height, g.relief, g.normal, g.sky, g.colour, g.matter]) this.gl.gl.deleteTexture(t)
  }

  private bake(name: string, n: number, set: Uniforms, format: number = this.gl.gl.RGBA8, mips = true): Target {
    const { gl } = this.gl,
      t = this.gl.target(n, n, format, null, mips)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.BLEND)
    this.gl.pass(t.f, name, set, n, n)
    return t
  }
  private filter(t: WebGLTexture, repeat = false): void {
    this.gl.gl.bindTexture(this.gl.gl.TEXTURE_2D, t)
    this.gl.sampling(true, repeat)
  }
  private keep(t: Target, repeat = false): WebGLTexture {
    this.filter(t.t, repeat)
    this.gl.gl.deleteFramebuffer(t.f)
    return t.t
  }

  /** Heights, with coarser copies averaged by hand: float textures may not be filtered. */
  private *floats(n: number, height: Float32Array): Steps<WebGLTexture> {
    const { gl } = this.gl,
      T = gl.TEXTURE_2D,
      mips = Math.log2(n) - 3,
      t = gl.createTexture()
    gl.bindTexture(T, t)
    gl.texStorage2D(T, mips, gl.R32F, n, n)
    gl.texParameteri(T, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST)
    gl.texParameteri(T, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(T, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(T, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    for (let level = 0, w = n, m = height; ; ) {
      gl.bindTexture(T, t)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      gl.texSubImage2D(T, level, 0, 0, w, w, gl.RED, gl.FLOAT, m)
      if (++level >= mips) return t
      const h = w >> 1,
        o = new Float32Array(h * h)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < h; x++) {
          const i = y * 2 * w + x * 2
          o[y * h + x] = (m[i] + m[i + 1] + m[i + w] + m[i + w + 1]) / 4
        }
        if (y % ROWS === ROWS - 1) yield
      }
      m = o
      w = h
    }
  }
}
