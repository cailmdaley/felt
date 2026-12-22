// Long work, done a few milliseconds at a time so that a finger never waits for it.

/** Work that stops at every `yield`, where a frame or a touch may come between. */
export type Steps<T = void> = Generator<void, T, void>

/** Do all of it now. */
export function whole<T>(work: Steps<T>): T {
  for (;;) {
    const step = work.next()
    if (step.done) return step.value
  }
}

/** Do it in turns of `ms`, then say so. `going` false stops it. Rejects where the work throws. */
export function spread<T>(work: Steps<T>, going: () => boolean = () => true, ms = 5): Promise<T | null> {
  return new Promise((done, fail) => {
    const turn = (): void => {
      try {
        if (!going()) {
          work.return(undefined as T)
          return done(null)
        }
        const until = performance.now() + ms
        do {
          const step = work.next()
          if (step.done) return done(step.value)
        } while (performance.now() < until)
      } catch (err) {
        return fail(err)
      }
      setTimeout(turn)
    }
    setTimeout(turn)
  })
}
