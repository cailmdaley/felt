/**
 * Client-side 16 kHz mono Opus encoder for phone audio upload.
 *
 * Uses `libopus-wasm` (loaded lazily via dynamic import so the board's main
 * bundle pays nothing until phone listening starts) and works identically on
 * iOS Safari, macOS Safari, Chrome, and Firefox without relying on WebCodecs
 * `AudioEncoder` (absent on iOS Safari < 26).
 *
 * Each 100 ms chunk of s16le 16 kHz mono PCM (1,600 samples) is encoded as
 * five 20 ms Opus frames (320 samples each) in VOIP wideband speech mode
 * (24 kbps VBR) and packed into one WebSocket binary frame as length-prefixed
 * packets: `<<len::16-big, packet::binary-size(len), ...>>`.
 */

import type { OpusEncoderHandle } from 'libopus-wasm'

export const OPUS_SAMPLE_RATE = 16_000
export const OPUS_CHANNELS = 1
/** 20 ms at 16 kHz: 5 frames per 100 ms audio chunk. */
export const OPUS_FRAME_SAMPLES = 320
/** 24 kbps VBR wideband speech — transparent ASR quality (~10× smaller than 256 kbps PCM). */
export const OPUS_BITRATE = 24_000
export const OPUS_COMPLEXITY = 6

export interface AudioEncoderLike {
  encodeChunk(pcm: ArrayBuffer): ArrayBuffer
  reset(): void
  close(): void
}

export interface OpusEncoderConfig {
  bitrate?: number
  complexity?: number
}

/** Pack raw Opus packets as `<<len::16-big, packet::binary, ...>>`. */
export function packOpusPackets(packets: readonly Uint8Array[]): ArrayBuffer {
  let total = 0
  for (const packet of packets) total += 2 + packet.byteLength
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  let offset = 0
  for (const packet of packets) {
    view.setUint16(offset, packet.byteLength, false)
    offset += 2
    out.set(packet, offset)
    offset += packet.byteLength
  }
  return out.buffer
}

/** Unpack a length-prefixed Opus frame back into raw Opus packets. */
export function unpackOpusPackets(buffer: ArrayBuffer): Uint8Array[] {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const packets: Uint8Array[] = []
  let offset = 0
  while (offset < bytes.byteLength) {
    if (offset + 2 > bytes.byteLength) throw new Error('truncated opus packet length')
    const len = view.getUint16(offset, false)
    offset += 2
    if (len === 0 || offset + len > bytes.byteLength) throw new Error('invalid opus packet length')
    packets.push(bytes.slice(offset, offset + len))
    offset += len
  }
  return packets
}

/** Create a 16 kHz mono speech Opus chunk encoder backed by libopus-wasm. */
export async function createOpusChunkEncoder(config: OpusEncoderConfig = {}): Promise<AudioEncoderLike> {
  const libopus = await import('libopus-wasm')
  const encoder: OpusEncoderHandle = await libopus.createEncoder({
    sampleRate: OPUS_SAMPLE_RATE,
    channels: OPUS_CHANNELS,
    frameSize: OPUS_FRAME_SAMPLES,
    application: libopus.Application.Voip,
    signal: libopus.Signal.Voice,
    bitrate: config.bitrate ?? OPUS_BITRATE,
    maxBandwidth: libopus.Bandwidth.Wideband,
    vbr: true,
    complexity: config.complexity ?? OPUS_COMPLEXITY,
  })
  let closed = false

  return {
    encodeChunk(pcm: ArrayBuffer): ArrayBuffer {
      if (closed) throw new Error('opus encoder is closed')
      const samples = new Int16Array(pcm)
      const packets: Uint8Array[] = []
      for (let offset = 0; offset + OPUS_FRAME_SAMPLES <= samples.length; offset += OPUS_FRAME_SAMPLES) {
        packets.push(encoder.encode(samples.subarray(offset, offset + OPUS_FRAME_SAMPLES)))
      }
      return packOpusPackets(packets)
    },
    reset(): void {
      if (!closed) encoder.reset()
    },
    close(): void {
      if (closed) return
      closed = true
      encoder.free()
    },
  }
}

/** Try creating an Opus encoder; returns null when WASM/Opus is unavailable. */
export async function tryCreateOpusChunkEncoder(config: OpusEncoderConfig = {}): Promise<AudioEncoderLike | null> {
  if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function') return null
  try {
    return await createOpusChunkEncoder(config)
  } catch {
    return null
  }
}
