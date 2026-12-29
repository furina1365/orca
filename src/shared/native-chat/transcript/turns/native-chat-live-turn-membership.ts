import { isAgentSessionReplyBoundary } from '../../../agent-session/journal/agent-session-reply-boundary'
import type { NativeChatMessage, NativeChatRole } from '../../native-chat-types'

// Use the owning turn’s liveness: its rows remain live while a newer prompt waits behind it.
export function isNativeChatRowInLiveWorkingTurn(
  turnKey: string | undefined,
  liveTurnKey: string | undefined,
  working: boolean,
  membershipUnresolved = false
): boolean {
  return (
    !membershipUnresolved &&
    working &&
    (liveTurnKey ? turnKey === liveTurnKey : turnKey === undefined)
  )
}

export function newestNativeChatUserTurnKey(
  messages: readonly { role: NativeChatRole; unsent?: boolean }[],
  turnKeys: readonly (string | undefined)[]
): string | undefined {
  const index = messages.findLastIndex(
    (message) => message.role === 'user' && message.unsent !== true
  )
  return index === -1 ? undefined : turnKeys[index]
}

/** An in-turn wake closes the preceding reply. Its marker's index groups that reply even when turns interleave. */
export function nativeChatClosedReplies(
  messages: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[]
): ReadonlyMap<string, number> {
  const closed = new Map<string, number>()
  const nextBoundary = new Map<string, number>()
  for (let index = messages.findLastIndex(isAgentSessionReplyBoundary); index >= 0; index -= 1) {
    const message = messages[index]!
    const key = turnKeys[index]
    if (key === undefined) {
      continue
    }
    if (isAgentSessionReplyBoundary(message)) {
      nextBoundary.set(key, index)
    } else if (message.role === 'assistant') {
      const boundary = nextBoundary.get(key)
      if (boundary !== undefined) {
        closed.set(message.id, boundary)
      }
    }
  }
  return closed
}
