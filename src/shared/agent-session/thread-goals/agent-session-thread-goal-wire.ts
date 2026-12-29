// What a client sends to change a structured session's thread goal (`agentSession.threadGoal`).

const MAX_INLINE_GOAL_CHARS = 4_000

/** Codex counts Unicode code points, so an astral character uses one place. */
export function exceedsInlineGoalLimit(objective: string): boolean {
  return (
    objective.length > MAX_INLINE_GOAL_CHARS &&
    (objective.length > MAX_INLINE_GOAL_CHARS * 2 ||
      Array.from(objective).length > MAX_INLINE_GOAL_CHARS)
  )
}

/** set activates the replacement objective without opening a separate turn. */
export type AgentSessionThreadGoalChange =
  | { kind: 'set'; objective: string }
  | {
      kind: 'status'
      status: 'active' | 'paused'
      /** Host-only: change only a goal Codex still reports in this status. */
      onlyFrom?: 'usageLimited'
    }
  | { kind: 'clear' }

export type AgentSessionThreadGoalResult = { change: AgentSessionThreadGoalChange['kind'] }
