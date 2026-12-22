// The few WebGL2 calls the land is drawn with, wrapped so that a pass is one line.
import type { Steps } from './spread.js'

export type Uniform = number | ArrayLike<number> | WebGLTexture
export type Uniforms = Record<string, Uniform>

export interface Target {
  w: number
  h: number
  t: WebGLTexture
  f: WebGLFramebuffer
}

interface Program {
  p: WebGLProgram
  sources: [string, string]
  shaders: WebGLShader[]
  uniforms: Map<string, [WebGLUniformLocation, number]> | null
}
/** A name, a vertex shader and a fragment shader. */
export type Source = readonly [name: string, vs: string, fs: string]

/** Whether the browser draws without a graphics card, as in a virtual machine. */
function isSoft(gl: WebGL2RenderingContext): boolean {
  const told = gl.getExtension('WEBGL_debug_renderer_info'),
    name: unknown = gl.getParameter(told ? told.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
  return typeof name === 'string' && /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name)
}

export class Gl {
  readonly gl: WebGL2RenderingContext
  /** Phones and small machines: fewer samples, smaller maps. */
  readonly small: boolean
  /** No graphics card: the processor draws every pixel, so there must be few of them. */
  readonly soft: boolean
  /** Formats for scene light and for its bloom: float where the device can draw to it. */
  readonly light: number
  readonly bloom: number
  private readonly programs = new Map<string, Program>()
  private readonly empty: WebGLVertexArrayObject
  private readonly anisotropy: EXT_texture_filter_anisotropic | null

  constructor(gl: WebGL2RenderingContext, small: boolean) {
    this.gl = gl
    this.soft = isSoft(gl)
    this.small = small || this.soft
    const full = !!gl.getExtension('EXT_color_buffer_float'),
      half = full || !!gl.getExtension('EXT_color_buffer_half_float')
    this.light = half ? gl.RGBA16F : gl.RGBA8
    this.bloom = full ? gl.R11F_G11F_B10F : this.light
    this.anisotropy = gl.getExtension('EXT_texture_filter_anisotropic')
    this.empty = gl.createVertexArray()
  }

  /** Start compiling a program. It is checked at its first use or by `compiled`, so several compile at once. */
  program([name, vs, fs]: Source): void {
    const { gl } = this,
      p = gl.createProgram()
    const shaders = (
      [
        [gl.VERTEX_SHADER, vs],
        [gl.FRAGMENT_SHADER, fs],
      ] as const
    ).map(([type, source]) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, source)
      gl.compileShader(s)
      gl.attachShader(p, s)
      return s
    })
    gl.linkProgram(p)
    this.programs.set(name, { p, sources: [vs, fs], shaders, uniforms: null })
  }

  /** See every program through, one to a step. With `wait`, a step does nothing while the graphics are still compiling. */
  *compiled(wait: boolean): Steps {
    const { gl } = this,
      parallel = wait ? gl.getExtension('KHR_parallel_shader_compile') : null
    for (const [name, q] of this.programs) {
      while (parallel && !gl.getProgramParameter(q.p, parallel.COMPLETION_STATUS_KHR)) yield
      this.uniformsOf(name, q)
      yield
    }
  }
  private uniformsOf(name: string, q: Program): NonNullable<Program['uniforms']> {
    const { gl } = this
    if (q.uniforms) return q.uniforms
    if (!gl.getProgramParameter(q.p, gl.LINK_STATUS)) {
      const log = [...q.shaders.map((s) => gl.getShaderInfoLog(s)), gl.getProgramInfoLog(q.p)].filter(Boolean).join('\n')
      throw new Error(`Program ${name}: ${log}`)
    }
    q.uniforms = new Map()
    const n = gl.getProgramParameter(q.p, gl.ACTIVE_UNIFORMS) as number
    for (let i = 0; i < n; i++) {
      const a = gl.getActiveUniform(q.p, i)!,
        at = gl.getUniformLocation(q.p, a.name)
      if (at) q.uniforms.set(a.name, [at, a.type])
    }
    return q.uniforms
  }

  /** Bind a program and set every uniform it reads. A missing one is a mistake, and says so. */
  use(name: string, set: Uniforms): void {
    const { gl } = this,
      q = this.programs.get(name)
    if (!q) throw new Error(`No program named ${name}`)
    const uniforms = this.uniformsOf(name, q)
    gl.useProgram(q.p)
    let unit = 0
    for (const [key, [at, type]] of uniforms) {
      const v = set[key.replace('[0]', '')]
      if (v === undefined) throw new Error(`Program ${name} needs ${key}`)
      if (type === gl.SAMPLER_2D || type === gl.SAMPLER_2D_SHADOW) {
        gl.activeTexture(gl.TEXTURE0 + unit)
        gl.bindTexture(gl.TEXTURE_2D, v as WebGLTexture)
        gl.uniform1i(at, unit++)
        continue
      }
      const a = v as number[]
      if (type === gl.FLOAT) gl.uniform1f(at, v as number)
      else if (type === gl.INT) gl.uniform1i(at, v as number)
      else if (type === gl.FLOAT_VEC2) gl.uniform2f(at, a[0], a[1])
      else if (type === gl.FLOAT_VEC3) gl.uniform3f(at, a[0], a[1], a[2])
      else if (type === gl.FLOAT_VEC4) gl.uniform4f(at, a[0], a[1], a[2], a[3])
      else gl.uniformMatrix4fv(at, false, a)
    }
  }

  /** A texture from bytes: four channels, three, or one. */
  image(
    w: number,
    h: number,
    data: Uint8Array,
    opts: { channels?: 1 | 3 | 4; repeat?: boolean; mips?: boolean } = {},
  ): WebGLTexture {
    const { gl } = this,
      { channels = 4, repeat = false, mips = true } = opts,
      t = gl.createTexture()
    const [inside, format] = channels === 4 ? [gl.RGBA8, gl.RGBA] : channels === 3 ? [gl.RGB8, gl.RGB] : [gl.R8, gl.RED]
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, inside, w, h, 0, format, gl.UNSIGNED_BYTE, data)
    this.sampling(mips, repeat)
    return t
  }

  /** How the bound texture is read. */
  sampling(mips: boolean, repeat = false): void {
    const { gl, anisotropy } = this,
      T = gl.TEXTURE_2D,
      wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE
    if (mips) gl.generateMipmap(T)
    gl.texParameteri(T, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR)
    gl.texParameteri(T, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(T, gl.TEXTURE_WRAP_S, wrap)
    gl.texParameteri(T, gl.TEXTURE_WRAP_T, wrap)
    if (mips && anisotropy) gl.texParameterf(T, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, this.small ? 2 : 6)
  }

  /** A texture to draw into. `old` is kept if it already fits. `mips` leaves room for smaller copies. */
  target(w: number, h: number, format: number, old?: Target | null, mips = false): Target {
    const { gl } = this
    if (old && old.w === w && old.h === h) return old
    if (old) this.drop(old)
    const t = gl.createTexture(),
      f = gl.createFramebuffer()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texStorage2D(gl.TEXTURE_2D, mips ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1, format, w, h)
    this.sampling(false)
    gl.bindFramebuffer(gl.FRAMEBUFFER, f)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0)
    return { w, h, t, f }
  }
  drop(target: Target): void {
    this.gl.deleteTexture(target.t)
    this.gl.deleteFramebuffer(target.f)
  }

  /** Bind nothing to draw from: the vertex shader makes its own triangle. */
  triangle(): void {
    this.gl.bindVertexArray(this.empty)
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3)
  }
  /** One full-screen pass into `to`, or into the page. */
  pass(to: WebGLFramebuffer | null, name: string, set: Uniforms, w: number, h: number): void {
    const { gl } = this
    gl.bindFramebuffer(gl.FRAMEBUFFER, to)
    gl.viewport(0, 0, w, h)
    this.use(name, set)
    this.triangle()
  }
}
