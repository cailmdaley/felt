import * as THREE from 'three'
import { BEACON } from '../scale.js'
import type { GeometryKind, MapTextures } from '../types.js'

export function makeBeaconMaterial(texture: THREE.CanvasTexture): THREE.PointsMaterial {
  const mat = new THREE.PointsMaterial({
    size: BEACON.px + 2,
    sizeAttenuation: false,
    vertexColors: true,
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  })
  mat.customProgramCacheKey = () => 'map-beacon-host-v1'
  mat.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aHostColor;\nvarying vec4 vHostColor;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHostColor = aHostColor;')
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec4 vHostColor;')
      .replace(
        '#include <map_particle_fragment>',
        `#include <map_particle_fragment>
if (vHostColor.a > 0.5) {
  float td = length(gl_PointCoord - vec2(0.79, 0.21));
  if (td < 0.21) {
    vec3 tCol = td < 0.145 ? vHostColor.rgb : vec3(0.16, 0.12, 0.09);
    float ta = 1.0 - smoothstep(0.175, 0.21, td);
    diffuseColor.rgb = mix(diffuseColor.rgb, tCol, ta);
    diffuseColor.a = max(diffuseColor.a, ta * opacity * vColor.a);
  }
}`,
      )
  }
  return mat
}

export function makeBatchMaterial(
  textures: MapTextures,
  kind: GeometryKind,
  role: string,
  glow: number,
  perInstanceGlow = false,
): THREE.Material {
  if (role === 'ao') {
    return new THREE.MeshBasicMaterial({
      color: '#ffffff',
      map: textures.ao,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    })
  }
  const useTex = kind === 'box' || kind === 'hex' || kind === 'gable'
  const rockRole = useTex && (role === 'rock' || role === 'granite' || role === 'slate')
  const archTexRole = useTex && (role === 'wall' || role === 'roof' || role === 'active')
  const tex =
    kind === 'hex' || rockRole || archTexRole || (useTex && role === 'river')
      ? textures[rockRole ? 'rock' : role] || null
      : null
  const isMetal = kind === 'dome' || role === 'dome' || role === 'copper' || role === 'metal'
  const rough =
    role === 'river'
      ? 0.24
      : role === 'shallow'
        ? 0.3
        : isMetal
          ? 0.42
          : role === 'snow'
            ? 0.76
            : 0.86
  const metal = isMetal ? 0.24 : role === 'river' ? 0.1 : 0
  const stdMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    map: tex,
    roughness: rough,
    metalness: metal,
    emissive: '#ffffff',
    emissiveIntensity: perInstanceGlow ? 1 : glow,
    flatShading:
      kind === 'canopy' ||
      kind === 'conifer' ||
      kind === 'gable' ||
      kind === 'hipCap' ||
      kind === 'hull' ||
      kind === 'sail',
  })
  if (perInstanceGlow) {
    stdMat.customProgramCacheKey = () => 'inst-per-glow-v1'
    stdMat.onBeforeCompile = shader => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;')
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vGlow;')
        .replace(
          '#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\n#if defined(USE_COLOR) || defined(USE_INSTANCING_COLOR)\ntotalEmissiveRadiance *= vColor.rgb * vGlow;\n#else\ntotalEmissiveRadiance *= vGlow;\n#endif',
        )
    }
  } else {
    stdMat.onBeforeCompile = shader => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n#if defined(USE_COLOR) || defined(USE_INSTANCING_COLOR)\ntotalEmissiveRadiance *= vColor.rgb;\n#endif',
      )
    }
  }
  if (role === 'smoke') {
    stdMat.transparent = true
    stdMat.opacity = 0.72
    stdMat.depthWrite = false
  }
  return stdMat
}
