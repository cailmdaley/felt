import { postDaemonJson } from '../board/daemonApi.js'
import { coarsePointer } from '../board/mobile.js'

/**
 * Where `go` took Rex. `place` says whether the fiber has a live worker:
 * `went` false with place `live` is a worker Rex could not show (no Mac app
 * attached to its server), with place `none` a fiber with no live worker.
 */
export interface GoAnswer { went: boolean; place: string }

/**
 * The one verb a page has for moving Rex: `POST /api/v1/go`, which the daemon
 * routes to the fiber's owner. It shows the fiber's live worker in Rex on
 * macOS (default) or iOS (`platform: 'ios'`) and starts nothing.
 */
export function go(
  base: string,
  fiber: { uid: string; host?: string },
  opts: { liveOnly?: boolean; platform?: 'macos' | 'ios' } = {},
): Promise<GoAnswer> {
  return postDaemonJson<GoAnswer>(
    base,
    '/api/v1/go',
    {
      fiber_id: fiber.uid,
      ...(fiber.host !== undefined ? { origin: fiber.host } : {}),
      ...(opts.liveOnly ? { live_only: true } : {}),
      ...(opts.platform ? { platform: opts.platform } : {}),
    },
    'Go failed',
  )
}

/** Goes to a global page's tab in Rex; `went` false when Rex has none to show. */
export const goToTab = (base: string, target: 'queue'): Promise<GoAnswer> =>
  postDaemonJson<GoAnswer>(base, '/api/v1/go', { target }, 'Go failed')

/**
 * Shows `fiber` in the Rex of the device in hand, the iPhone's under a finger
 * and the Mac's otherwise, and says what the reader would not see for
 * themselves: that Rex moved behind this page (`inRex` false), that there was
 * no live session to show, or that Rex could not be reached (`ok` false).
 */
export function goInRex(
  page: { base: string; inRex: boolean; say(text: string, ok: boolean): void },
  fiber: { uid: string; host?: string },
  name: string,
  phone = coarsePointer(),
): void {
  go(page.base, fiber, phone ? { platform: 'ios' } : {}).then(
    answer => {
      const words = rexWords(answer, name, phone, page.inRex)
      if (words) page.say(words, answer.went)
    },
    (error: unknown) => page.say(error instanceof Error ? error.message : String(error), false),
  )
}

function rexWords(answer: GoAnswer, name: string, phone: boolean, inRex: boolean): string {
  if (!answer.went) {
    if (answer.place === 'none') return `${name} is not running.`
    return phone ? 'Rex on iPhone is not connected.' : `Rex could not show ${name}.`
  }
  // The iPhone's in-app browser lies over Rex until ✓ closes it.
  const tap = phone && !inRex ? ' — tap ✓' : ''
  if (answer.place === 'view') return `${name} has no live session. Rex shows its page${tap}`
  return tap && `Switched Rex to ${name}${tap}`
}
