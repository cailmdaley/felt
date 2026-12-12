import { Voice } from '../board/voice.js'

/** A document's one {@link Voice}, mounted when a thread's dock first asks for it: one poll and one stream however many threads the document shows. */
export class PageVoice {
  private voice: Voice | null = null
  private readonly base: string
  constructor(base: string) { this.base = base }
  get(): Voice {
    if (!this.voice) { this.voice = new Voice(this.base); this.voice.mount() }
    return this.voice
  }
  dispose(): void { this.voice?.dispose() }
}
