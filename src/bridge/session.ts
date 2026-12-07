// One OpenCode conversation's agy state, as the session manager (registry.ts) keeps it, and the events that end or
// realign it.
// Never: starts, stops or talks to agy; the manager does. Only the shapes and two small helpers live here, so the
// modules that read a session (tools, agy requests) need not import the manager.
// Invariants: `forgetAgySession` clears everything tied to one agy session id together.
import type { AcpProcess } from "../acp/process.js"
import type { McpToolDescriptor } from "../mcp-relay.js"
import type { AgyMode } from "./permissions.js"
import type { Turn } from "./stream.js"

interface SessionContextSnapshot {
  readonly systemText: string
  readonly agent: string
  readonly toolSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: unknown }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
  /** Fingerprint of `mcpDescriptors`, computed once with the snapshot (see `acpToolsSignatureFor`). */
  readonly relayedSignature?: string
}

export type SessionDisposeReason = "deleted" | "interrupted" | "failed"

/** OpenCode events that end an agy session, and why. The keys are exactly the events the plugin subscribes to. */
export const SESSION_END_EVENTS = {
  "session.deleted": "deleted",
  "session.execution.interrupted": "interrupted",
  "session.execution.failed": "failed",
} as const satisfies Record<string, SessionDisposeReason>

/** OpenCode events after which agy's session no longer matches the conversation (`realignSession`). */
export const SESSION_CHANGE_EVENTS = {
  "session.revert.committed": "reverted",
  "session.moved": "moved",
} as const satisfies Record<string, "reverted" | "moved">

export const SESSION_CHANGE_EVENT_TYPES = Object.keys(SESSION_CHANGE_EVENTS) as (keyof typeof SESSION_CHANGE_EVENTS)[]

export const SESSION_END_EVENT_TYPES = Object.keys(SESSION_END_EVENTS) as (keyof typeof SESSION_END_EVENTS)[]

/**
 * OpenCode's own busy/idle signal for a session. `started` is published before OpenCode builds the request (and runs
 * the `context` hook); the other three end the busy period. Idle release follows these instead of polling.
 */
export const EXECUTION_STARTED_EVENT = "session.execution.started"

export const EXECUTION_EVENT_TYPES: (
  | typeof EXECUTION_STARTED_EVENT
  | "session.execution.succeeded"
  | "session.execution.failed"
  | "session.execution.interrupted"
)[] = [
  EXECUTION_STARTED_EVENT,
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]

export interface BridgeSession {
  /** Metadata of the latest user message (from the context hook): tells automations and watches apart (R10). */
  promptMetadata?: Readonly<Record<string, unknown>>
  /** Whether this is a subagent child session; looked up once (R10). */
  childSession?: boolean
  /** Forms (agy questions) currently shown for this session; aborted when the turn ends. */
  readonly openForms: Set<AbortController>
  /** agy permission requests still waiting on OpenCode; answered `cancelled` when the turn ends. */
  readonly openPermissions: Set<AbortController>
  readonly sessionID: string
  cwd: string
  acpSessionId?: string
  proc?: AcpProcess
  lastModelId?: string
  lastModeApplied?: AgyMode
  /** Epoch ms of the last turn start; the idle release waits until this is old enough. */
  lastActivityAt?: number
  /** OpenCode reported an execution for this session that has not ended yet: its process is never idle-released. */
  inExecution?: boolean
  /** Releases the process once the session has stayed idle; set while a process is live and the session idle. */
  idleTimer?: ReturnType<typeof setTimeout>
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: Turn
  startLock?: Promise<void>
  /** Bumped by both resets (`underResetLock`) to invalidate in-flight starts. See docs/ARCHITECTURE.md. */
  startGeneration: number
  /**
   * Settles when the latest reset's cleanup (including runStorageRemove)
   * finishes. Joiners and stale-start retries await it before reading storage
   * or spawning, so a replacement session never resumes a half-torn-down id.
   */
  resetLock?: Promise<void>
  /**
   * Set when a fresh `agy acp` session is installed while the OpenCode thread
   * already has prior turns (e.g. resume failed).
   * Consumed by the next real turn, which restores context via text handoff.
   */
  pendingFreshHandoff?: boolean
  /**
   * Settles when the latest `proc.prompt()` so a follow-up turn can wait for a
   * cancelled prompt to settle server-side before sending a new prompt on
   * the same live proc. Never rejects; cleared on settle.
   */
  settlingPrompt?: Promise<void>
  /** Foreground reservations held by live doStream turns (excluded from idle LRU). */
  foregroundCount?: number
  lastContextUsed?: number
  /**
   * Signature of the MCP tool set actually served to `acpSessionId` at
   * session/new time (`agy acp` fetches `tools/list` once and caches it).
   * Compared against the live snapshot in `ensureAcpSession` so a
   * mid-session tool change forces a fresh ACP
   * session instead of reusing a stale 0-tool id.
   */
  acpToolsSignature?: string
}

export interface EnsuredSession {
  readonly proc: AcpProcess
  readonly acpSessionId: string
  readonly freshSession: boolean
}

/** The session's current agy process and session id, when both are live. */
export function liveSession(s: BridgeSession): EnsuredSession | undefined {
  if (!s.proc || s.proc.isClosed || !s.acpSessionId) return undefined
  return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession: false }
}

/** Cancels the session's pending idle release, if any. */
export function clearIdleTimer(s: BridgeSession): void {
  if (s.idleTimer) clearTimeout(s.idleTimer)
  s.idleTimer = undefined
}

/**
 * Drops what only ever describes the agy session that was just lost: the session id, its tool-set signature, and the
 * model and mode applied to it. The next turn configures them again. The stored id is removed separately.
 */
export function clearAcpIdentity(s: BridgeSession): void {
  s.acpSessionId = undefined
  s.acpToolsSignature = undefined
  s.lastModelId = undefined
  s.lastModeApplied = undefined
}

/** Forgets everything tied to the current agy session, so the next turn starts a fresh one and configures it. */
export function forgetAgySession(s: BridgeSession): void {
  s.acpSessionId = undefined
  s.acpToolsSignature = undefined
  s.lastModelId = undefined
  s.lastModeApplied = undefined
  s.pendingFreshHandoff = undefined
  s.settlingPrompt = undefined
  s.lastContextUsed = undefined
}
