import { conversationDestinations, conversationDevice, conversationOpening, openDestination, resolveDestination, type ConversationDestination, type WorkerOpener } from '../board/conversationOpening.js'
import { hasLiveWorker, type KanbanCard } from '../board/KanbanTypes.js'
import { attachConversation } from '../board/sessionHistory.js'
import { slug } from '../board/threadOutline.js'
import { go } from './go.js'

/** Where a constitution's Console goes from this device: a destination for its worker, or its last session reopened. */
export type ConsoleRoute = { reopen: false; destination: ConversationDestination } | { reopen: true }

/** Switch the iPhone's Rex app directly to `card` via `POST /api/v1/go` (`platform: 'ios'`). */
export function rexPhoneOpener(base: string, card: KanbanCard, say: (text: string) => void): () => void {
  return () => {
    const who = slug(card)
    void go(base, { uid: card.uid ?? card.id, host: card.originId ?? card.shuttleHost ?? '' }, { platform: 'ios' }).then(
      answer => {
        if (answer.went) say(`Switched Rex to ${who} — tap ✓`)
        else say(answer.place === 'none' ? `${who} is not running.` : 'Rex on iPhone is not connected.')
      },
      (error: unknown) => say(error instanceof Error ? error.message : String(error)),
    )
  }
}

/** The Console's route for `card`, or null when it has nowhere to go. */
export function consoleRoute(card: KanbanCard, openWorker: WorkerOpener, openRexPhone?: () => void): ConsoleRoute | null {
  const device = conversationDevice()
  const destination = resolveDestination(conversationDestinations(card, device, openWorker, openRexPhone))
  if (device.desktop && card.sessionUuid && !hasLiveWorker(card) && destination?.id !== conversationOpening()) return { reopen: true }
  return destination ? { reopen: false, destination } : null
}

/** What the Console does for `card`, in words. */
export function consoleLabel(card: KanbanCard, route: ConsoleRoute): string {
  const who = slug(card)
  return route.reopen
    ? `Reopen ${who}'s last session${card.shuttleHost ? ` on ${card.shuttleHost}` : ''}`
    : `Open ${who}'s conversation in ${route.destination.label}`
}

/** Opens `card`'s conversation by its route: a destination at once, a past session through the daemon; a failure is said. */
export function openConsole(base: string, card: KanbanCard, route: ConsoleRoute, say: (text: string) => void): Promise<void> {
  if (!route.reopen) {
    openDestination(route.destination)
    return Promise.resolve()
  }
  return attachConversation(base, { session: card.sessionUuid!, shuttle_host: card.shuttleHost ?? null }, say)
}
