import type { NativeChatMessage } from '../../../../../../src/shared/native-chat/native-chat-types'
import { deriveNativeChatRowContent } from '../../../../../../src/shared/native-chat/transcript/row-content/native-chat-row-content'
import { nativeChatClosedReplies } from '../../../../../../src/shared/native-chat/transcript/turns/native-chat-live-turn-membership'

function speaks(row: NativeChatMessage): boolean {
  if (row.role !== 'assistant') {
    return false
  }
  const { hasText, hasImages } = deriveNativeChatRowContent(row.blocks)
  return hasText || hasImages
}

/** Copy and ⋯ sit under the last words of each finished reply. */
export function mobileNativeChatReplyActionIndices(
  rows: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[],
  inLiveWorkingTurn: (index: number) => boolean,
  /** A reply that draws nothing under one that stays in view, which keeps the actions. */
  givesWay?: (index: number) => boolean
): ReadonlySet<number> {
  const indices = new Set<number>()
  const closed = nativeChatClosedReplies(rows, turnKeys)
  const seenReplies = new Set<string | number>()
  let laterKeylessSpeaker = false
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const turnKey = turnKeys[index]
    const row = rows[index]!
    if (turnKey === undefined) {
      if (row.role === 'user') {
        laterKeylessSpeaker = false
      } else if (!laterKeylessSpeaker && speaks(row)) {
        if (!inLiveWorkingTurn(index)) {
          indices.add(index)
        }
        laterKeylessSpeaker = true
      }
      continue
    }
    const boundary = closed.get(row.id)
    const reply = boundary ?? turnKey
    if (!seenReplies.has(reply) && speaks(row) && !givesWay?.(index)) {
      if (boundary !== undefined || !inLiveWorkingTurn(index)) {
        indices.add(index)
      }
      seenReplies.add(reply)
    }
  }
  return indices
}

/** While the agent still works, its newest reply is not the end of its work, even past its turn. */
export function mobileNativeChatSettledReplyActions(
  rows: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[],
  inLiveWorkingTurn: (index: number) => boolean,
  isWorking: boolean,
  givesWay?: (index: number) => boolean
): ReadonlySet<number> {
  const indices = mobileNativeChatReplyActionIndices(rows, turnKeys, inLiveWorkingTurn, givesWay)
  if (!isWorking) {
    return indices
  }
  // We add replies from newest to oldest.
  const [newest] = indices
  // Only a reply with an explicit end can already have actions in the working turn.
  if (newest === undefined || inLiveWorkingTurn(newest)) {
    return indices
  }
  // A person's message or a newer reply after it keeps it settled.
  for (let index = newest + 1; index < rows.length; index += 1) {
    const row = rows[index]!
    if (
      row.role === 'user' ||
      (row.role === 'assistant' &&
        deriveNativeChatRowContent(row.blocks).hasText &&
        !givesWay?.(index))
    ) {
      return indices
    }
  }
  const settled = new Set(indices)
  settled.delete(newest)
  return settled
}
