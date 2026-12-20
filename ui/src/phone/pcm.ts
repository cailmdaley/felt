/**
 * The phone mic's audio arithmetic: the browser's float samples at the
 * device's own rate in, hark's s16le 16 kHz mono out, plus energy-based
 * speech gating with pre-roll and tail hangover. Pure, so the worklet runs
 * it and the suite tests it.
 */

export const SAMPLE_RATE = 16_000
/** 100 ms of 16 kHz audio: one WebSocket frame. */
export const CHUNK_SAMPLES = 1_600
export const CHUNK_MS = 100

/** Default RMS speech threshold (~-42 dBFS): catches quiet speech while gating room silence. */
export const DEFAULT_VAD_THRESHOLD = 0.008
/** Default pre-roll ring capacity: 4 × 100 ms = 400 ms so opening syllables are never clipped. */
export const DEFAULT_PRE_ROLL_CHUNKS = 4
/** Default tail hangover: 20 × 100 ms = 2.0 s so pauses and utterance ends flush cleanly. */
export const DEFAULT_HANGOVER_CHUNKS = 20

/**
 * Low-pass windowed-sinc taps for a cutoff of `cutoffHz` at `rate`, odd in
 * length and normalized to unit DC gain.
 */
export function lowPassTaps(rate: number, cutoffHz: number, length: number): Float32Array {
  const taps = new Float32Array(length)
  const fc = cutoffHz / rate
  const middle = (length - 1) / 2
  let sum = 0
  for (let k = 0; k < length; k++) {
    const x = k - middle
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x)
    const blackman = 0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (length - 1)) +
      0.08 * Math.cos((4 * Math.PI * k) / (length - 1))
    taps[k] = sinc * blackman
    sum += taps[k]
  }
  for (let k = 0; k < length; k++) taps[k] /= sum
  return taps
}

/**
 * A streaming resampler. Downsampling first low-passes the input below the
 * output's Nyquist (a Blackman-windowed sinc, about 2 taps per kHz of input
 * rate, cut at 7 kHz for a 16 kHz output), then reads the filtered stream by
 * linear interpolation at the output spacing. Upsampling only interpolates;
 * equal rates pass through.
 * State carries across calls, so chunk boundaries leave no seams.
 */
export class Resampler {
  readonly inRate: number
  readonly outRate: number
  private readonly taps: Float32Array | null
  private readonly history: Float32Array
  private readonly step: number
  /** Position of the next output sample, in filtered samples from the start
   *  of the current input chunk; -1 is the previous chunk's last one. */
  private position = 0
  private previous = 0

  constructor(inRate: number, outRate = SAMPLE_RATE) {
    if (!(inRate > 0) || !(outRate > 0)) throw new Error(`invalid sample rates ${inRate} → ${outRate}`)
    this.inRate = inRate
    this.outRate = outRate
    this.step = inRate / outRate
    if (inRate > outRate) {
      const length = 2 * Math.floor(inRate / 1000) + 1
      this.taps = lowPassTaps(inRate, 0.4375 * outRate, length)
      this.history = new Float32Array(length - 1)
    } else {
      this.taps = null
      this.history = new Float32Array(0)
    }
  }

  process(input: Float32Array): Float32Array {
    if (this.inRate === this.outRate) return Float32Array.from(input)
    const filtered = this.filter(input)
    const n = filtered.length
    if (n === 0) return new Float32Array(0)
    const out: number[] = []
    while (Math.floor(this.position) + 1 <= n - 1) {
      const i = Math.floor(this.position)
      const frac = this.position - i
      const a = i < 0 ? this.previous : filtered[i]
      const b = filtered[i + 1]
      out.push(a + (b - a) * frac)
      this.position += this.step
    }
    this.position -= n
    this.previous = filtered[n - 1]
    return Float32Array.from(out)
  }

  private filter(input: Float32Array): Float32Array {
    const taps = this.taps
    if (!taps) return input
    const keep = this.history.length
    const extended = new Float32Array(keep + input.length)
    extended.set(this.history)
    extended.set(input, keep)
    const out = new Float32Array(input.length)
    const length = taps.length
    for (let n = 0; n < input.length; n++) {
      // extended[n + keep] is input[n]; the filter reaches back length - 1.
      let acc = 0
      const end = n + keep
      for (let k = 0; k < length; k++) acc += taps[k] * extended[end - k]
      out[n] = acc
    }
    this.history.set(extended.subarray(extended.length - keep))
    return out
  }
}

/** Float samples in [-1, 1] as signed 16-bit little-endian PCM, clipped. */
export function floatToS16LE(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(samples.length * 2)
  const view = new DataView(buffer)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(i * 2, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true)
  }
  return buffer
}

/** Mix a frame's channels down to one. */
export function mixToMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0)
  if (channels.length === 1) return channels[0]
  const out = new Float32Array(channels[0].length)
  for (const channel of channels) for (let i = 0; i < out.length; i++) out[i] += channel[i]
  for (let i = 0; i < out.length; i++) out[i] /= channels.length
  return out
}

/** A chunk ready to send, and how loud it was (peak and RMS, 0–1). */
export interface PcmChunk {
  pcm: ArrayBuffer
  peak: number
  rms: number
}

/** Gathers resampled audio into fixed-size chunks. */
export class Chunker {
  readonly size: number
  private readonly pending: Float32Array
  private filled = 0

  constructor(size = CHUNK_SAMPLES) {
    this.size = size
    this.pending = new Float32Array(size)
  }

  push(samples: Float32Array): PcmChunk[] {
    const chunks: PcmChunk[] = []
    let offset = 0
    while (offset < samples.length) {
      const take = Math.min(this.size - this.filled, samples.length - offset)
      this.pending.set(samples.subarray(offset, offset + take), this.filled)
      this.filled += take
      offset += take
      if (this.filled === this.size) {
        let peak = 0
        let sumSq = 0
        for (let i = 0; i < this.size; i++) {
          const s = this.pending[i]
          const abs = Math.abs(s)
          if (abs > peak) peak = abs
          sumSq += s * s
        }
        chunks.push({
          pcm: floatToS16LE(this.pending),
          peak: Math.min(1, peak),
          rms: Math.sqrt(sumSq / this.size),
        })
        this.filled = 0
      }
    }
    return chunks
  }
}

export interface SpeechGateOptions {
  /** Minimum chunk RMS energy considered speech (default 0.008, ~-42 dBFS). */
  threshold?: number
  /** Number of 100 ms chunks retained in the pre-roll ring (default 4 = 400 ms). */
  preRollChunks?: number
  /** Number of quiet 100 ms chunks transmitted after speech drops (default 20 = 2.0 s). */
  hangoverChunks?: number
  /** Start gated immediately rather than after an initial hangover window. */
  initialSilent?: boolean
}

export interface SpeechGateStep {
  /** Chunks to transmit now (empty while silent; includes flushed pre-roll on onset). */
  chunks: PcmChunk[]
  /** True on the single step where hangover expired and the stream entered silence. */
  enteredSilence: boolean
  /** Whether the gate is currently transmitting speech/hangover. */
  speaking: boolean
}

/**
 * Energy/RMS speech gate with pre-roll ring buffer and tail hangover.
 *
 * Starts active for one hangover window so speech right after tapping Listen
 * streams immediately. Once `hangoverChunks` consecutive quiet chunks pass,
 * the gate transitions to silent, buffers the last `preRollChunks` suppressed
 * chunks, and emits no audio until RMS reaches `threshold`, at which point the
 * pre-roll flushes immediately before the active chunk so opening syllables
 * are never clipped.
 */
export class SpeechGate {
  readonly threshold: number
  readonly preRollChunks: number
  readonly hangoverChunks: number
  readonly preRollMs: number

  private _silent: boolean
  private hangoverRemaining: number
  private preRoll: PcmChunk[] = []

  constructor(options: SpeechGateOptions = {}) {
    this.threshold = options.threshold ?? DEFAULT_VAD_THRESHOLD
    this.preRollChunks = Math.max(0, options.preRollChunks ?? DEFAULT_PRE_ROLL_CHUNKS)
    this.hangoverChunks = Math.max(0, options.hangoverChunks ?? DEFAULT_HANGOVER_CHUNKS)
    this.preRollMs = this.preRollChunks * CHUNK_MS
    this._silent = options.initialSilent ?? false
    this.hangoverRemaining = this._silent ? 0 : this.hangoverChunks
  }

  get silent(): boolean {
    return this._silent
  }

  push(chunk: PcmChunk): SpeechGateStep {
    if (chunk.rms >= this.threshold) {
      this.hangoverRemaining = this.hangoverChunks
      if (this._silent) {
        this._silent = false
        const flushed = this.preRoll
        this.preRoll = []
        flushed.push(chunk)
        return { chunks: flushed, enteredSilence: false, speaking: true }
      }
      return { chunks: [chunk], enteredSilence: false, speaking: true }
    }

    if (!this._silent) {
      if (this.hangoverRemaining > 0) {
        this.hangoverRemaining -= 1
        if (this.hangoverRemaining === 0) {
          this._silent = true
          return { chunks: [chunk], enteredSilence: true, speaking: false }
        }
        return { chunks: [chunk], enteredSilence: false, speaking: true }
      }
      this._silent = true
      this.bufferPreRoll(chunk)
      return { chunks: [], enteredSilence: true, speaking: false }
    }

    this.bufferPreRoll(chunk)
    return { chunks: [], enteredSilence: false, speaking: false }
  }

  private bufferPreRoll(chunk: PcmChunk): void {
    if (this.preRollChunks === 0) return
    if (this.preRoll.length >= this.preRollChunks) this.preRoll.shift()
    this.preRoll.push(chunk)
  }
}
