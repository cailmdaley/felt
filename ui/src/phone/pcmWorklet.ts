/**
 * The phone mic's AudioWorklet: the mic at the device's own rate in, gated
 * 100 ms chunks of s16le 16 kHz mono posted to the tab, each with its peak
 * level. During gated silence it posts lightweight heartbeats with peak level
 * instead of silent PCM buffers so the tab's meter and liveness checks stay
 * live without sending audio over the network.
 *
 * It runs in the AudioWorkletGlobalScope, whose globals TypeScript's DOM lib
 * does not describe, so the few it uses are declared here.
 */

import { Chunker, Resampler, SpeechGate, mixToMono } from './pcm'

declare const sampleRate: number
declare function registerProcessor(name: string, processor: new () => unknown): void
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}

class PcmProcessor extends AudioWorkletProcessor {
  private readonly resampler = new Resampler(sampleRate)
  private readonly chunker = new Chunker()
  private readonly gate = new SpeechGate()

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0]
    if (channels && channels.length > 0) {
      for (const chunk of this.chunker.push(this.resampler.process(mixToMono(channels)))) {
        const step = this.gate.push(chunk)
        for (const out of step.chunks) {
          this.port.postMessage({ type: 'audio', pcm: out.pcm, peak: out.peak }, [out.pcm])
        }
        if (step.enteredSilence) {
          this.port.postMessage({ type: 'silence', peak: chunk.peak, preRollMs: this.gate.preRollMs })
        } else if (step.chunks.length === 0) {
          this.port.postMessage({ type: 'heartbeat', peak: chunk.peak })
        }
      }
    }
    return true
  }
}

registerProcessor('pcm-16k', PcmProcessor)
