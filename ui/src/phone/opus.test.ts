import { describe, expect, it } from 'vitest'
import { createDecoder } from 'libopus-wasm'
import { CHUNK_SAMPLES, floatToS16LE } from './pcm'
import {
  OPUS_CHANNELS,
  OPUS_SAMPLE_RATE,
  createOpusChunkEncoder,
  packOpusPackets,
  unpackOpusPackets,
} from './opus'

function speechLikeChunk(startSample: number): ArrayBuffer {
  const samples = new Float32Array(CHUNK_SAMPLES)
  for (let i = 0; i < CHUNK_SAMPLES; i++) {
    const t = (startSample + i) / OPUS_SAMPLE_RATE
    // Harmonic speech-like formant signal (fundamental 180 Hz + formants at 540, 1440, 2700 Hz).
    samples[i] =
      0.28 * Math.sin(2 * Math.PI * 180 * t) +
      0.18 * Math.sin(2 * Math.PI * 540 * t) +
      0.10 * Math.sin(2 * Math.PI * 1440 * t) +
      0.04 * Math.sin(2 * Math.PI * 2700 * t)
  }
  return floatToS16LE(samples)
}

describe('opus packet framing', () => {
  it('round-trips packed length-prefixed Opus packets', () => {
    const packets = [Uint8Array.from([1, 2, 3]), Uint8Array.from([9]), Uint8Array.from([4, 5, 6, 7])]
    const packed = packOpusPackets(packets)
    expect(packed.byteLength).toBe(2 + 3 + 2 + 1 + 2 + 4)
    expect(unpackOpusPackets(packed)).toEqual(packets)
  })

  it('rejects truncated or zero-length packed frames', () => {
    expect(() => unpackOpusPackets(new Uint8Array([0]).buffer)).toThrow(/truncated/)
    expect(() => unpackOpusPackets(new Uint8Array([0, 0]).buffer)).toThrow(/invalid/)
    expect(() => unpackOpusPackets(new Uint8Array([0, 5, 1, 2]).buffer)).toThrow(/invalid/)
  })
})

describe('opus chunk encoder', () => {
  it('compresses 16 kHz mono 100 ms chunks to ~24 kbps (~10x smaller) and decodes cleanly', async () => {
    const encoder = await createOpusChunkEncoder()
    const decoder = await createDecoder({ sampleRate: OPUS_SAMPLE_RATE, channels: OPUS_CHANNELS })
    try {
      let rawBytes = 0
      let opusBytes = 0
      const decodedSamples: number[] = []
      const inputSamples: number[] = []

      // Encode 1.0 s (10 × 100 ms chunks)
      for (let c = 0; c < 10; c++) {
        const pcm = speechLikeChunk(c * CHUNK_SAMPLES)
        rawBytes += pcm.byteLength
        const view = new Int16Array(pcm)
        for (let i = 0; i < view.length; i++) inputSamples.push(view[i])

        const packed = encoder.encodeChunk(pcm)
        opusBytes += packed.byteLength
        const packets = unpackOpusPackets(packed)
        expect(packets).toHaveLength(5) // 5 × 20 ms frames per 100 ms chunk

        for (const packet of packets) {
          const out = decoder.decode(packet)
          expect(out.length).toBe(320)
          for (let i = 0; i < out.length; i++) decodedSamples.push(out[i])
        }
      }

      // Raw 16 kHz s16le mono = 32,000 bytes/sec; 24 kbps Opus + framing ≈ 3,000 bytes/sec.
      expect(rawBytes).toBe(32_000)
      expect(opusBytes).toBeGreaterThan(1_000)
      expect(opusBytes).toBeLessThan(4_200)
      expect(decodedSamples.length).toBe(inputSamples.length)

      // Check RMS energy preservation past Opus's ~6.5 ms encoder lookahead.
      const settledIn = inputSamples.slice(1_600)
      const settledOut = decodedSamples.slice(1_600)
      const rms = (arr: number[]) => Math.sqrt(arr.reduce((s, v) => s + v * v, 0) / arr.length)
      expect(rms(settledOut) / rms(settledIn)).toBeGreaterThan(0.85)
      expect(rms(settledOut) / rms(settledIn)).toBeLessThan(1.15)

      encoder.reset()
      const afterReset = encoder.encodeChunk(speechLikeChunk(0))
      expect(unpackOpusPackets(afterReset)).toHaveLength(5)
    } finally {
      encoder.close()
      encoder.close() // idempotent
      decoder.free()
    }
  })
})
