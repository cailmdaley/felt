// Batched instanced signal overlays (halos, ground rings, lighthouse rings/beams,
// additive glows, and lens highlight rings) so any number of active threads
// draws in at most 5–6 draw calls instead of one Mesh/Sprite per signal.

import * as THREE from 'three'
import { VIEW_DIRECTION } from './camera.js'
import { hash } from './layout.js'
import type { LensState, MapTextures, PickOwner, SignalEntry } from './types.js'

const BILLBOARD_PITCH = -Math.atan2(VIEW_DIRECTION.y, VIEW_DIRECTION.z)
const AMBIENT_TYPES = new Set<SignalEntry['type']>(['beam', 'ring', 'ask-ring', 'lantern-glow'])

interface InstancedSignalBucket {
  mesh: THREE.InstancedMesh
  entries: SignalEntry[]
  active: SignalEntry[]
}

export interface SignalBatches {
  readonly group: THREE.Group
  readonly entries: readonly SignalEntry[]
  updateLighting(
    night: boolean,
    lodTier: number,
    lens: LensState | null,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
  animate(t: number): void
  hasVisibleAmbient(onScreen: (x: number, y: number, z: number) => boolean): boolean
}

function makeBucket(
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  entries: SignalEntry[],
  withColor = false,
): InstancedSignalBucket | null {
  if (!entries.length) {
    geo.dispose()
    mat.dispose()
    return null
  }
  const mesh = new THREE.InstancedMesh(geo, mat, entries.length)
  mesh.castShadow = false
  mesh.receiveShadow = false
  mesh.frustumCulled = false
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
  if (withColor) {
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(entries.length * 3), 3)
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage)
  }
  mesh.count = 0
  mesh.visible = false
  return { mesh, entries, active: [] }
}

/** Build instanced signal draw batches for all signal specs collected during `dress()`. */
export function buildSignalBatches(
  entries: readonly SignalEntry[],
  textures: Partial<MapTextures>,
  haloTexture: THREE.Texture | null,
): SignalBatches {
  const group = new THREE.Group()
  const halos: SignalEntry[] = []
  const groundRings: SignalEntry[] = []
  const rings: SignalEntry[] = []
  const beams: SignalEntry[] = []
  const glows: SignalEntry[] = []
  const lensRings: SignalEntry[] = []

  for (const e of entries) {
    if (e.type === 'halo') halos.push(e)
    else if (e.type === 'ask-ring' || e.type === 'forge-ring') groundRings.push(e)
    else if (e.type === 'ring') rings.push(e)
    else if (e.type === 'beam') beams.push(e)
    else if (e.type === 'lantern-glow' || e.type === 'forge-glow' || e.type === 'review-glow') glows.push(e)
    else if (e.type === 'lens-ring') lensRings.push(e)
  }

  const haloGeo = new THREE.PlaneGeometry(1, 1)
  haloGeo.rotateX(-Math.PI / 2)
  const haloBucket = makeBucket(
    haloGeo,
    new THREE.MeshBasicMaterial({
      color: '#ffffff',
      map: haloTexture ?? null,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
    }),
    halos,
    true,
  )

  const groundRingGeo = new THREE.RingGeometry(0.78, 0.89, 36)
  groundRingGeo.rotateX(-Math.PI / 2)
  const groundRingBucket = makeBucket(
    groundRingGeo,
    new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
    }),
    groundRings,
    true,
  )

  const ringGeo = new THREE.TorusGeometry(0.42, 0.024, 8, 36)
  ringGeo.rotateX(Math.PI / 2)
  const ringBucket = makeBucket(
    ringGeo,
    new THREE.MeshBasicMaterial({
      color: '#ffe8a8',
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
    }),
    rings,
  )

  const beamGeo = new THREE.ConeGeometry(0.54, 3.1, 20, 1, true)
  beamGeo.rotateZ(Math.PI / 2)
  beamGeo.translate(1.55, 0, 0)
  const beamBucket = makeBucket(
    beamGeo,
    new THREE.MeshBasicMaterial({
      color: '#ffe49c',
      map: textures.beam ?? null,
      transparent: true,
      opacity: 0.24,
      side: THREE.DoubleSide,
      forceSinglePass: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    }),
    beams,
  )

  const glowGeo = new THREE.PlaneGeometry(1, 1)
  glowGeo.rotateX(BILLBOARD_PITCH)
  const glowBucket = makeBucket(
    glowGeo,
    new THREE.MeshBasicMaterial({
      color: '#ffffff',
      map: textures.lanternGlow ?? haloTexture ?? null,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
    glows,
    true,
  )

  const lensRingGeo = new THREE.RingGeometry(0.94, 1.04, 36)
  lensRingGeo.rotateX(-Math.PI / 2)
  const lensRingBucket = makeBucket(
    lensRingGeo,
    new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 1,
      depthWrite: false,
    }),
    lensRings,
    true,
  )

  for (const b of [haloBucket, groundRingBucket, ringBucket, beamBucket, glowBucket, lensRingBucket]) {
    if (b) group.add(b.mesh)
  }

  const dummy = new THREE.Object3D()
  const cTmp = new THREE.Color()
  const cAskRing = new THREE.Color('#f5be4e')
  const cForgeRing = new THREE.Color('#f2b254')
  const cLanternGlow = new THREE.Color('#ffd980')
  const cForgeGlow = new THREE.Color('#ffc86b')
  const cReviewGlow = new THREE.Color('#f2d394')
  const cLensPav = new THREE.Color('#7dd3c4')
  const cLensStd = new THREE.Color('#ffce63')
  const cHaloAsk = new THREE.Color('#ffffff')
  const cHaloWork = new THREE.Color('#d8c8b0')

  let lastTime = 0
  let curLodTier = 1

  function writeStaticMatrices(bucket: InstancedSignalBucket, t = lastTime): void {
    const active = bucket.active
    for (let i = 0; i < active.length; i++) {
      const e = active[i]
      let sc = e.scale
      let rotY = 0
      if (e.type === 'beam') {
        rotY = t * 0.52 + hash(e.n.id) * 6
      } else if (e.type === 'ring' || e.type === 'ask-ring') {
        sc *= 1 + Math.sin(t * 2.3) * 0.1
      } else if (e.type === 'lantern-glow') {
        sc *= 1 + Math.sin(t * 2.3 + hash(e.n.id) * 6) * 0.07
      }
      dummy.position.set(e.x, e.y, e.z)
      dummy.rotation.set(0, rotY, 0)
      dummy.scale.set(sc, sc, sc)
      dummy.updateMatrix()
      bucket.mesh.setMatrixAt(i, dummy.matrix)
    }
    bucket.mesh.count = active.length
    bucket.mesh.visible = active.length > 0
    if (active.length > 0) {
      bucket.mesh.instanceMatrix.clearUpdateRanges()
      bucket.mesh.instanceMatrix.addUpdateRange(0, active.length * 16)
      bucket.mesh.instanceMatrix.needsUpdate = true
    }
  }

  function updateLighting(
    night: boolean,
    lodTier: number,
    lens: LensState | null,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    curLodTier = lodTier
    const showBuildingSignals = lodTier >= 1
    const reviewLens = lens?.type === 'state' && lens.value === 'review'

    const isSignalHit = (e: SignalEntry): boolean => !lens || matchesFn(e.n)

    if (haloBucket) {
      const mat = haloBucket.mesh.material as THREE.MeshBasicMaterial
      mat.opacity = night ? 0.86 : 0.22
      haloBucket.active = showBuildingSignals ? haloBucket.entries.filter(isSignalHit) : []
      const col = haloBucket.mesh.instanceColor!
      for (let i = 0; i < haloBucket.active.length; i++) {
        const c = haloBucket.active[i].ask ? cHaloAsk : cHaloWork
        col.setXYZ(i, c.r, c.g, c.b)
      }
      if (haloBucket.active.length > 0) {
        col.clearUpdateRanges()
        col.addUpdateRange(0, haloBucket.active.length * 3)
        col.needsUpdate = true
      }
      writeStaticMatrices(haloBucket)
    }

    if (groundRingBucket) {
      const mat = groundRingBucket.mesh.material as THREE.MeshBasicMaterial
      mat.opacity = night ? 0.8 : 0.62
      groundRingBucket.active = showBuildingSignals ? groundRingBucket.entries.filter(isSignalHit) : []
      const col = groundRingBucket.mesh.instanceColor!
      for (let i = 0; i < groundRingBucket.active.length; i++) {
        const c = groundRingBucket.active[i].type === 'ask-ring' ? cAskRing : cForgeRing
        col.setXYZ(i, c.r, c.g, c.b)
      }
      if (groundRingBucket.active.length > 0) {
        col.clearUpdateRanges()
        col.addUpdateRange(0, groundRingBucket.active.length * 3)
        col.needsUpdate = true
      }
      writeStaticMatrices(groundRingBucket)
    }

    if (ringBucket) {
      const mat = ringBucket.mesh.material as THREE.MeshBasicMaterial
      mat.opacity = night ? 0.86 : 0.62
      ringBucket.active = showBuildingSignals ? ringBucket.entries.filter(isSignalHit) : []
      writeStaticMatrices(ringBucket)
    }

    if (beamBucket) {
      const mat = beamBucket.mesh.material as THREE.MeshBasicMaterial
      mat.opacity = night ? 0.56 : 0.24
      const nextBlend = night ? THREE.AdditiveBlending : THREE.NormalBlending
      if (mat.blending !== nextBlend) {
        mat.blending = nextBlend
        mat.needsUpdate = true
      }
      beamBucket.active = showBuildingSignals ? beamBucket.entries.filter(isSignalHit) : []
      writeStaticMatrices(beamBucket)
    }

    if (glowBucket) {
      glowBucket.active = showBuildingSignals ? glowBucket.entries.filter(isSignalHit) : []
      const col = glowBucket.mesh.instanceColor!
      for (let i = 0; i < glowBucket.active.length; i++) {
        const e = glowBucket.active[i]
        let intensity: number
        if (e.type === 'lantern-glow') {
          cTmp.copy(cLanternGlow)
          intensity = night ? 0.94 : 0.58
        } else if (e.type === 'forge-glow') {
          cTmp.copy(cForgeGlow)
          intensity = night ? 0.95 : 0.28
        } else {
          cTmp.copy(cReviewGlow)
          intensity = reviewLens ? (night ? 0.66 : 0.42) : night ? 0.46 : 0.22
        }
        col.setXYZ(i, cTmp.r * intensity, cTmp.g * intensity, cTmp.b * intensity)
      }
      if (glowBucket.active.length > 0) {
        col.clearUpdateRanges()
        col.addUpdateRange(0, glowBucket.active.length * 3)
        col.needsUpdate = true
      }
      writeStaticMatrices(glowBucket)
    }

    if (lensRingBucket) {
      if (!lens) {
        lensRingBucket.active = []
      } else {
        lensRingBucket.active = lensRingBucket.entries.filter(e => {
          if (!matchesFn(e.n)) return false
          const liveCity = e.n.state !== 'closed' && e.n.state !== 'settled'
          const searchDirect = lens.type === 'search' && lens.cityIds.has(e.n.id)
          return lens.type === 'search' ? searchDirect || liveCity : lens.type !== 'shared' || liveCity
        })
      }
      const col = lensRingBucket.mesh.instanceColor!
      for (let i = 0; i < lensRingBucket.active.length; i++) {
        const c = lensRingBucket.active[i].pavilion ? cLensPav : cLensStd
        col.setXYZ(i, c.r, c.g, c.b)
      }
      if (lensRingBucket.active.length > 0) {
        col.clearUpdateRanges()
        col.addUpdateRange(0, lensRingBucket.active.length * 3)
        col.needsUpdate = true
      }
      writeStaticMatrices(lensRingBucket)
    }
  }

  function animate(t: number): void {
    lastTime = t
    if (curLodTier < 1) return
    if (beamBucket && beamBucket.active.length > 0) writeStaticMatrices(beamBucket, t)
    if (ringBucket && ringBucket.active.length > 0) writeStaticMatrices(ringBucket, t)
    if (groundRingBucket && groundRingBucket.active.length > 0) writeStaticMatrices(groundRingBucket, t)
    if (glowBucket && glowBucket.active.length > 0) writeStaticMatrices(glowBucket, t)
  }

  function hasVisibleAmbient(onScreen: (x: number, y: number, z: number) => boolean): boolean {
    if (curLodTier < 1) return false
    for (const b of [beamBucket, ringBucket, groundRingBucket, glowBucket]) {
      if (!b || !b.mesh.visible) continue
      for (const e of b.active) {
        if (AMBIENT_TYPES.has(e.type) && onScreen(e.n.x, e.n.elevation, e.n.z)) return true
      }
    }
    return false
  }

  return { group, entries, updateLighting, animate, hasVisibleAmbient }
}
