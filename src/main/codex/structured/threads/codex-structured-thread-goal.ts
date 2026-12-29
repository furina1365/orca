import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { AGENT_SESSION_GOAL_CONTROL_COPY } from '#shared/agent-session/view/agent-session-goal-control-copy'
import type { StructuredAgentSessionAdapter } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { installCodexRequestedSettings } from '../catalog/codex-structured-requested-settings'
import {
  throwIfSignalAborted,
  waitForPromiseWithSignal
} from '#shared/concurrency/abort-signal-reason'
import {
  exceedsInlineGoalLimit,
  type AgentSessionThreadGoalChange
} from '#shared/agent-session/thread-goals/agent-session-thread-goal-wire'
import {
  isCodexAppServerRequestError,
  isCodexGoalsDisabledError
} from '../../app-server/codex-app-server-request-error'
import type { CodexSession } from '../session-lifecycle/codex-structured-session-state'
import { readRecord } from '../../app-server/codex-item-field-readers'

const GOAL_READ_TIMEOUT_MS = 5_000
const GOAL_FILE_TIMEOUT_MS = 5_000

type CodexThreadGoalChange = NonNullable<StructuredAgentSessionAdapter['changeThreadGoal']>
type CodexThreadGoalRequest = {
  method: 'thread/goal/set' | 'thread/goal/clear'
  params: Record<string, unknown>
}

export function codexThreadGoalRequests(
  threadId: string,
  change: AgentSessionThreadGoalChange,
  replacesGoal: boolean
): CodexThreadGoalRequest[] {
  const clear: CodexThreadGoalRequest = {
    method: 'thread/goal/clear',
    params: { threadId, origin: 'user' }
  }
  if (change.kind === 'clear') {
    return [clear]
  }
  if (change.kind === 'status') {
    return [
      { method: 'thread/goal/set', params: { threadId, origin: 'user', status: change.status } }
    ]
  }
  // Clear replacements to reset identity/usage; activating a goal starts work without a turn.
  return [
    ...(replacesGoal ? [clear] : []),
    {
      method: 'thread/goal/set',
      params: { threadId, origin: 'user', objective: change.objective, status: 'active' }
    }
  ]
}

/** After Codex refuses a status change, whether it had no goal to change; unknown counts as a goal. */
async function codexThreadGoalMissing(
  session: Pick<CodexSession, 'connection' | 'threadId'>,
  timeoutMs: number | undefined
): Promise<boolean> {
  try {
    const read = await session.connection.request(
      'thread/goal/get',
      { threadId: session.threadId },
      { timeoutMs }
    )
    return typeof read === 'object' && read !== null && 'goal' in read && read.goal === null
  } catch {
    return false
  }
}

function readCodexClearedFlag(response: unknown): boolean | undefined {
  return typeof response === 'object' &&
    response !== null &&
    'cleared' in response &&
    typeof response.cleared === 'boolean'
    ? response.cleared
    : undefined
}

export async function changeCodexThreadGoal(
  session: Pick<CodexSession, 'connection' | 'threadId'>,
  change: AgentSessionThreadGoalChange,
  replacesGoal: boolean,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
  onSet?: () => void
): ReturnType<CodexThreadGoalChange> {
  let cleared = false
  if (change.kind === 'status' && change.onlyFrom) {
    // Short and abortable: the read holds the chat's operation lane, which Stop waits behind.
    const read = await waitForPromiseWithSignal(
      session.connection.request(
        'thread/goal/get',
        { threadId: session.threadId },
        { timeoutMs: Math.min(timeoutMs ?? GOAL_READ_TIMEOUT_MS, GOAL_READ_TIMEOUT_MS) }
      ),
      signal
    )
    if (readRecord(readRecord(read).goal).status !== change.onlyFrom) {
      return { ok: false, rejected: `The goal is no longer ${change.onlyFrom}.` }
    }
  }
  try {
    for (const request of codexThreadGoalRequests(session.threadId, change, replacesGoal)) {
      throwIfSignalAborted(signal)
      if (request.method === 'thread/goal/set') {
        onSet?.()
      }
      const response = await session.connection.request(request.method, request.params, {
        timeoutMs
      })
      // A clear on its own reports whether a goal existed; Codex says nothing else when none did.
      if (change.kind === 'clear' && readCodexClearedFlag(response) === false) {
        return { ok: false, rejected: AGENT_SESSION_GOAL_CONTROL_COPY.noGoal }
      }
      cleared ||= request.method === 'thread/goal/clear'
    }
  } catch (error) {
    if (isCodexGoalsDisabledError(error)) {
      return { ok: false, rejected: error.message, goalsDisabled: true }
    }
    if (isCodexAppServerRequestError(error)) {
      // Codex words a missing goal with internal ids; say it in the user's terms instead.
      if (change.kind === 'status') {
        throwIfSignalAborted(signal)
        const missing = await codexThreadGoalMissing(session, timeoutMs)
        throwIfSignalAborted(signal)
        if (missing) {
          return { ok: false, rejected: AGENT_SESSION_GOAL_CONTROL_COPY.noGoal }
        }
      }
      return {
        ok: false,
        rejected: cleared
          ? 'Codex cleared the previous goal but could not set the new goal. Set the goal again to continue.'
          : error.message
      }
    }
    throw error
  }
  return { ok: true }
}

async function setCodexFileGoal(
  session: CodexSession,
  objective: string,
  input: Parameters<CodexThreadGoalChange>[0],
  timeoutMs: number | undefined,
  current: () => boolean
): ReturnType<CodexThreadGoalChange> {
  const home = session.appServerHome
  const paths = home?.startsWith('/') ? posix : win32
  const rejected = {
    ok: false,
    rejected: 'Codex could not save the long goal. The goal was not changed.'
  } as const
  if (!home || !paths.isAbsolute(home)) {
    return rejected
  }
  const directory = paths.join(home, 'attachments', randomUUID())
  const path = paths.join(directory, 'goal-objective.md')
  // Codex CLI recognizes this exact reference and opens the original objective for editing.
  const reference = `Read the Codex goal objective file at ${path} before continuing.`
  if (exceedsInlineGoalLimit(reference)) {
    return rejected
  }
  const { connection, acquisitionGeneration } = session
  const options = { timeoutMs: Math.min(timeoutMs ?? GOAL_FILE_TIMEOUT_MS, GOAL_FILE_TIMEOUT_MS) }
  const ownsGoal = () =>
    !input.signal?.aborted &&
    current() &&
    !session.ended &&
    !connection.closed &&
    session.fence === input.fence &&
    session.acquisitionGeneration === acquisitionGeneration
  let created = false
  let keep = false
  try {
    try {
      throwIfSignalAborted(input.signal)
      await connection.request('fs/createDirectory', { path: directory, recursive: true }, options)
      created = true
      if (!ownsGoal()) {
        return rejected
      }
      await connection.request(
        'fs/writeFile',
        { path, dataBase64: Buffer.from(objective).toString('base64') },
        options
      )
    } catch {
      return rejected
    }
    if (!ownsGoal()) {
      return rejected
    }
    const result = await changeCodexThreadGoal(
      session,
      { kind: 'set', objective: reference },
      input.replacesGoal,
      timeoutMs,
      input.signal,
      () => {
        // A lost set reply may still leave a live goal pointing at the file.
        keep = true
      }
    )
    keep = result.ok
    return result
  } finally {
    if (created && !keep) {
      await connection
        .request('fs/remove', { path: directory, recursive: true, force: true }, options)
        .catch(() => {})
    }
  }
}

export async function changeCodexThreadGoalWithSettings(
  session: CodexSession,
  input: Parameters<CodexThreadGoalChange>[0],
  timeoutMs: number | undefined,
  current: () => boolean
): ReturnType<CodexThreadGoalChange> {
  const startsWork =
    input.change.kind === 'set' ||
    (input.change.kind === 'status' && input.change.status === 'active')
  if (startsWork) {
    const installed = await installCodexRequestedSettings(session, input, timeoutMs, current)
    if (!installed.ok) {
      return { ok: false, rejected: installed.rejected }
    }
  } else {
    throwIfSignalAborted(input.signal)
    if (!current() || session.ended || session.fence !== input.fence) {
      throw new Error('codex goal acquisition ended')
    }
  }
  if (input.change.kind === 'set' && exceedsInlineGoalLimit(input.change.objective)) {
    return setCodexFileGoal(session, input.change.objective, input, timeoutMs, current)
  }
  return changeCodexThreadGoal(session, input.change, input.replacesGoal, timeoutMs, input.signal)
}
