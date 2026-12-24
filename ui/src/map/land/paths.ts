// Ways on the ground: trodden earth, paler and broader the more it is walked, and a line of light
// where a way is picked out. It stands on the land as towns do, and with none laid it draws nothing.
import type { Piece } from '../ways.js'
import type { Frame, Standing } from './engine.js'
import type { Gl, Source } from './gl.js'
import { COMMON, LIT } from './shaders.js'

const VS =
  COMMON +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 iA; layout(location=2) in vec4 iB; layout(location=3) in vec4 iC; layout(location=4) in vec2 iD; // both ends · their normals · along, length, sea, hue · worn, lit
uniform mat4 uVP; uniform float uPix,uReach; out vec3 vP; out vec3 vQ; flat out vec4 vC; out float vPx;
void main(){ float v=iD.x, lit=iD.y; vec2 b=mix(iA.xy,iA.zw,aG.x), n=mix(iB.xy,iB.zw,aG.x);
  vec3 to=vec3(uEye.x-b.x,uEye.y,uEye.z-b.y); float d=length(to), side=dot(vec3(n.x,0.,n.y),to/d); float px=d*uPix/clamp(sqrt(max(1.-side*side,0.)),.28,1.); vPx=px; // as broad on the screen when seen from the side
  float w=mix(.012,.10,v*v), wide=max(w*1.7,px*(1.1+4.4*v*v+3.*lit)); vec2 p=b+n*(aG.y-.5)*wide; vQ=vec3((aG.y-.5)*wide,iC.x+aG.x*iC.y,wide); vC=vec4(w*.5,v,lit,iC.w+iC.z*2.);
  vP=vec3(p.x,max(stand(p),0.),p.y); vec3 V=normalize(uEye-vP);
  gl_Position=iC.x>uReach?vec4(2.,2.,2.,1.):uVP*vec4(vP+V*(.006+d*.0042),1.); }`
const FS =
  COMMON +
  LIT +
  `
in vec3 vP; in vec3 vQ; flat in vec4 vC; in float vPx; out vec4 o;
void main(){ vec3 L=lightAt(vP.z); float px=vPx, v=vC.y, lit=vC.z; bool sea=vC.w>=2.; float hue=sea?vC.w-2.:vC.w; vec2 uv=toUV(vP.xz); vec4 nt=texture(uN,uv), n1=texture(uNo,vP.xz*2.3), n2=texture(uNo,vP.xz*9.); vec2 nxz=nt.xy*2.-1.; vec3 N=normalize(vec3(nxz.x,sqrt(max(0.,1.-dot(nxz,nxz))),nxz.y));
  float reach=max(vC.x,px*(.38+1.9*v*v+.9*lit)), x=abs(vQ.x+(n1.r-.5)*vC.x*1.3), a=1.-smoothstep(reach*.55,reach*1.25,x);
  vec3 alb=mix(vec3(.30,.215,.125),vec3(.62,.50,.335),v)*(.72+.34*n1.g+.30*n2.r); // earth, trodden paler
  float grass=smoothstep(.15,.75,n2.g*.6+n1.b*.5)*(1.-v); a*=mix(.16,.97,smoothstep(0.,.8,v))*(1.-.55*grass*(1.-smoothstep(.004,.03,px)));
  if(sea){ alb=vec3(.80,.86,.88); a*=.62*(1.-smoothstep(.35,.45,abs(fract(vQ.y*1.1)-.5)*2.)); N=vec3(0.,1.,0.); }
  float ao=mix(texture(uAO,uv).r,1.,.25), sh=mix(texture(uSh,uv).r,1.,.25)*cloudShade(vP.xz); vec3 c=alb*(uSunCol*max(dot(N,L),0.)*sh+mix(uHorizon*.55+uAmb*.35,uAmb,N.y*.5+.5)*ao);
  c+=alb*vec3(1.,.62,.26)*uNight*v*.55;
  vec3 glow=mix(mix(vec3(1.45,.72,.10),vec3(.92,.20,.07),hue),vec3(.07,.035,.02),.8*smoothstep(.66,.84,x/reach)); // a dark edge keeps the light legible by day
  c=mix(c,glow*(1.+uNight*.4),min(1.,lit*1.15)); a=max(a,min(1.,lit*1.2)*(1.-smoothstep(reach*1.02,reach*1.3,x)));
  c=mix(c,uAmb*1.15+uSunCol*.30,mist(vP,uv)); o=vec4(haze(c,vP),a); }`

/** The longest straight piece of a way, world units: it has to lie on the ground. */
const STRAIGHT = 0.16
const FLOATS = 14

export class Paths implements Standing {
  readonly programs: readonly Source[] = [['path', VS, FS]]
  dirty = false
  /** Triangle strips laid. */
  count = 0
  /** How far along each way it shows. */
  private reach = 0
  private longest = 0
  private data = new Float32Array(0)
  private gl: Gl | null = null
  private vao: WebGLVertexArrayObject | null = null
  private buffer: WebGLBuffer | null = null

  /** Lay these in place of the ones before. */
  lay(pieces: readonly Piece[]): void {
    const f: number[] = []
    this.longest = 0
    for (const { xz, sea, along, worn, lit, hue } of pieces) {
      const n = xz.length / 2
      const normal = (i: number): [number, number] => {
        const [a, b] = [Math.max(0, i - 1) * 2, Math.min(n - 1, i + 1) * 2]
        const [x, z] = [xz[b] - xz[a], xz[b + 1] - xz[a + 1]]
        const l = Math.hypot(x, z) || 1
        return [-z / l, x / l]
      }
      let far = along
      for (let i = 0; i + 1 < n; i++) {
        const ends = [...xz.slice(2 * i, 2 * i + 4), ...normal(i), ...normal(i + 1)]
        const length = Math.hypot(ends[2] - ends[0], ends[3] - ends[1])
        const parts = Math.max(1, Math.ceil(length / STRAIGHT))
        const between = (at: number, t: number): number[] => [0, 1].map(k => ends[at + k] + (ends[at + 2 + k] - ends[at + k]) * t)
        for (let k = 0; k < parts; k++) {
          const [t, u] = [k / parts, (k + 1) / parts]
          f.push(...between(0, t), ...between(0, u), ...between(4, t), ...between(4, u), far + length * t, length / parts, +(sea[i] && sea[i + 1]), hue, worn, lit)
        }
        far += length
      }
      this.longest = Math.max(this.longest, far)
    }
    this.data = new Float32Array(f)
    this.count = f.length / FLOATS
    this.dirty = true
    if (this.gl) this.upload()
  }
  /** Show each way as far as `part` of the longest, 0 to 1. */
  grow(part: number): void {
    this.reach = part * this.longest
    this.dirty = true
  }
  settle(gl: Gl): void {
    if (this.gl === gl) return
    this.gl = gl
    this.vao = null
    if (this.count) this.upload()
  }
  private upload(): void {
    const { gl } = this.gl!
    if (!this.vao) {
      this.vao = gl.createVertexArray()
      gl.bindVertexArray(this.vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
      this.buffer = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
      for (const [k, size] of [4, 4, 4, 2].entries()) {
        gl.enableVertexAttribArray(k + 1)
        gl.vertexAttribPointer(k + 1, size, gl.FLOAT, false, FLOATS * 4, k * 16)
        gl.vertexAttribDivisor(k + 1, 1)
      }
      gl.bindVertexArray(null)
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
    gl.bufferData(gl.ARRAY_BUFFER, this.data, gl.STATIC_DRAW)
  }
  draw({ gl: G, uniforms }: Frame): void {
    if (!this.count || !this.vao || !this.reach) return
    const { gl } = G
    G.use('path', { ...uniforms, uReach: this.reach })
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE)
    gl.depthMask(false)
    gl.bindVertexArray(this.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count)
    gl.bindVertexArray(null)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
  }
}
