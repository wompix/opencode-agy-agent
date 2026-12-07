// Purpose: the lifecycle of a session's agy process once it exists: idle release, resets (hard and soft), interrupts,
// deletion and plugin disposal.
// Never: starts an agy session (see session-start.ts), or decides what a request may do.
// Invariants: a reset publishes `resetLock` before any await, invalidates an in-flight start (`startGeneration`) and
// waits it out; an idle process is released only with no turn, start, execution or settling prompt in flight.
import { ACP_PROVIDER_ID } from "../prompt/history.js"
import { TURN_END_MESSAGES } from "./messages.js"
import { hasIdleProc, MAX_LIVE_PROCS, type ProcessPool } from "./process-pool.js"
import { type BridgeSession, clearIdleTimer, forgetAgySession, type SessionDisposeReason } from "./session.js"
import {
  buildUsage,
  closeOpenBlocks,
  closeTurnStream,
  emitPart,
  emitTextBlock,
  failPendingCalls,
  finishControllerWithError,
  finishUnconfirmedNativeTools,
  promptResult,
  settleTurnOutput,
  type Turn,
} from "./stream.js"

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 2000

/** Waits for a cancelled prompt to settle (either way), but not past `SETTLING_PROMPT_TIMEOUT_MS`; `false` means it hung. */
export function settlesInTime(settling: Promise<unknown>): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), SETTLING_PROMPT_TIMEOUT_MS)
    const settled = () => {
      clearTimeout(timer)
      resolve(true)
    }
    void settling.then(settled, settled)
  })
}

export interface SessionLifecycleDeps {
  readonly sessions: Map<string, BridgeSession>
  readonly procs: ProcessPool
  readonly idleReleaseMs: number
  readonly isDisposed: () => boolean
  readonly markDisposed: () => void
  readonly removeStoredId: (sessionID: string) => Promise<void>
  readonly stopRelay: () => Promise<void>
}

/** Withdraws the forms and permission prompts agy left open: nobody can answer them for it any longer. */
export function withdrawOpenAsks(session: BridgeSession): void {
  for (const form of session.openForms) form.abort()
  for (const permission of session.openPermissions) permission.abort()
}

export class SessionLifecycle {
  constructor(private readonly deps: SessionLifecycleDeps) {}

  /**
   * OpenCode started an execution for this session (`session.execution.started`, published before it builds the
   * request): its process is busy until OpenCode reports the execution ended, so no idle release can land between the
   * `context` hook and the turn.
   */
  noteExecutionStarted(sessionID: string): void {
    const session = this.deps.sessions.get(sessionID)
    if (!session) return
    session.inExecution = true
    clearIdleTimer(session)
  }

  /** OpenCode's execution for this session ended (succeeded, failed or interrupted): the idle countdown starts. */
  noteExecutionEnded(sessionID: string): void {
    const session = this.deps.sessions.get(sessionID)
    if (!session) return
    session.inExecution = false
    this.armIdleRelease(session)
  }

  /**
   * Releases the session's process after `idleReleaseMs` with nothing in flight. Armed when OpenCode reports the session
   * idle and, as a fallback that needs no event, when a turn starts; `noteExecutionStarted` cancels it. One timer per
   * session, unref'd, so nothing polls and nothing keeps OpenCode alive.
   */
  armIdleRelease(session: BridgeSession, delay = this.deps.idleReleaseMs): void {
    clearIdleTimer(session)
    if (this.deps.isDisposed() || !session.proc) return
    const timer = setTimeout(() => {
      if (session.idleTimer === timer) session.idleTimer = undefined
      void this.releaseWhenIdle(session)
    }, delay)
    timer.unref?.()
    session.idleTimer = timer
  }

  /**
   * Conservative on purpose: only the in-memory process goes, and the stored agy session id is kept, so the next turn
   * resumes the same conversation. A session OpenCode reports busy is left alone (its execution end re-arms the
   * timer); one with something else still in flight is looked at again later.
   */
  private async releaseWhenIdle(session: BridgeSession): Promise<void> {
    if (
      this.deps.isDisposed() ||
      this.deps.sessions.get(session.sessionID) !== session ||
      session.inExecution ||
      !session.proc
    )
      return
    if (!hasIdleProc(session)) return this.armIdleRelease(session)
    const idleFor = Date.now() - (session.lastActivityAt ?? 0)
    if (idleFor < this.deps.idleReleaseMs) return this.armIdleRelease(session, this.deps.idleReleaseMs - idleFor)
    await this.releaseIdleProc(session)
  }

  /**
   * Disposes an idle session's process but keeps its agy session id, so the next turn resumes it. The tool snapshot is
   * kept on purpose: OpenCode runs the `context` hook (which builds it) before the request reaches `streamTurn`, so a
   * release can land in between. Dropping it there would start the turn with no relayed tools and no agent for
   * permission decisions, and the next request would open a new agy session for the "changed" tools.
   */
  private releaseIdleProc(session: BridgeSession): Promise<void> {
    clearIdleTimer(session)
    const proc = session.proc
    if (!proc) return Promise.resolve()
    this.deps.procs.retire(proc)
    session.proc = undefined
    return proc.dispose().catch(() => {})
  }

  /**
   * Keeps live agy children under MAX_LIVE_PROCS before a new one is spawned. At the limit the least recently used
   * idle process is released (its conversation resumes on its next turn). Synchronous up to the returned promise, so
   * the check and the caller's spawn cannot interleave with another start.
   */
  makeRoomForProc(): Promise<void> | undefined {
    if (!this.deps.procs.atLimit()) return undefined
    const victim = this.deps.procs.leastRecentlyUsedIdle(this.deps.sessions.values())
    if (!victim) {
      throw new Error(
        `agy is already running ${this.deps.procs.size} sessions with turns in progress (limit ${MAX_LIVE_PROCS}). ` +
          "Wait for one of them to finish, then try again.",
      )
    }
    return this.releaseIdleProc(victim)
  }

  async resetSession(sessionID: string, reason = "Session reset by user"): Promise<void> {
    const session = this.deps.sessions.get(sessionID)
    if (!session) return
    await this.underResetLock(session, reason, async () => {
      if (session.proc) {
        const proc = session.proc
        const acpSid = session.acpSessionId
        this.deps.procs.markRetired(proc)
        session.proc = undefined
        session.acpSessionId = undefined
        if (acpSid) await proc.closeSession(acpSid).catch(() => {})
        await proc.dispose().catch(() => {})
        this.deps.procs.untrack(proc)
      }
    })
  }

  /**
   * The shared shape of both resets. Publishes a completion barrier BEFORE doing anything async: joiners in
   * ensureAcpSession (and its stale-start retry) await this lock, so a replacement session never reads storage or
   * spawns until the cleanup, including the storage removal, has fully finished. Then it invalidates and waits out
   * any in-flight start (so it cannot install a stale proc), ends the running turn, runs `release`, and forgets the
   * agy session. A foreground turn already awaiting ensureAcpSession transparently retries after the reset; that
   * post-reset install is by design.
   */
  private async underResetLock(session: BridgeSession, reason: string, release: () => Promise<void>): Promise<void> {
    let releaseReset: () => void = () => {}
    const resetGate = new Promise<void>((r) => {
      releaseReset = r
    })
    const prevReset = session.resetLock
    session.resetLock = resetGate
    try {
      if (prevReset) {
        try {
          await prevReset
        } catch {}
      }
      session.startGeneration++
      const inFlight = session.startLock
      if (inFlight) {
        try {
          await inFlight
        } catch {}
      }
      await this.handleInterrupt(session.sessionID, reason)
      await release()
      forgetAgySession(session)
      await this.deps.removeStoredId(session.sessionID)
    } finally {
      if (session.resetLock === resetGate) session.resetLock = undefined
      releaseReset()
    }
  }

  /**
   * The conversation changed under agy: OpenCode reverted it to an earlier message (agy's session still holds the
   * reverted turns) or moved it to another directory (agy works in the old one). agy's session no longer matches, so it
   * is set aside, and the next message a person sends starts a fresh one and hands the remaining history over as text,
   * as a fork from an earlier message does (D7). Nothing is sent to agy now. A conversation not loaded here only loses
   * its stored id, so it is never resumed outdated.
   */
  async realignSession(sessionID: string, change: "reverted" | "moved"): Promise<void> {
    if (!this.deps.sessions.has(sessionID)) return this.deps.removeStoredId(sessionID)
    // A move needs a new process too: the running one was started in the old directory.
    if (change === "moved") return this.resetSession(sessionID, "Conversation moved to another directory")
    return this.softResetForHandoff(sessionID)
  }

  async deleteSession(sessionID: string): Promise<void> {
    // A conversation not loaded here (not used since OpenCode started) still has its agy id in storage: forget it.
    if (!this.deps.sessions.has(sessionID)) return this.deps.removeStoredId(sessionID)
    await this.resetSession(sessionID, "Session deleted")
    const session = this.deps.sessions.get(sessionID)
    // A request still in setup (`foregroundCount`) may yet start a process for this session. Forgetting the session
    // then would leave that process running untracked; kept, the idle reaper releases it.
    if (session && !session.activeTurn && !session.startLock && !session.foregroundCount) {
      clearIdleTimer(session)
      this.deps.sessions.delete(sessionID)
    }
  }

  /**
   * Applies what a session-ending OpenCode event requires, and no more:
   * - interrupted / failed: cancel the running turn. The agy process and its session id are kept, because agy's own
   *   context is worth more than a relaunch plus a lossy text handoff, and Esc is routine.
   * - deleted: the conversation is gone; tear everything down and forget the persisted id.
   */
  async disposeSession(sessionID: string, reason: SessionDisposeReason): Promise<void> {
    if (reason === "deleted") return this.deleteSession(sessionID)
    if (!this.deps.sessions.has(sessionID)) return
    await this.handleInterrupt(sessionID, TURN_END_MESSAGES[reason])
  }

  /** Live `agy` children owned by this manager. Zero after `disposeAll()`. */
  liveProcessCount(): number {
    return this.deps.procs.size
  }

  /**
   * Soft reset (a reverted conversation, `realignSession`): closes the old ACP session
   * server-side but KEEPS the live `agy` proc (no respawn, no re-auth).
   * The next turn creates a fresh ACP session on the same proc with the
   * current tools and restores history via the plain-text handoff.
   * The full `resetSession` (proc dispose) is for a deleted conversation;
   * Esc, failures and agent mode changes keep the session.
   */
  async softResetForHandoff(sessionID: string): Promise<void> {
    const session = this.deps.sessions.get(sessionID)
    if (!session) return
    await this.underResetLock(session, "Session reset for handoff", async () => {
      const settling = session.settlingPrompt
      if (settling && !(await settlesInTime(settling))) await this.dropWedgedProc(session, settling)
      if (session.proc && !session.proc.isClosed && session.acpSessionId) {
        try {
          await session.proc.closeSession(session.acpSessionId)
        } catch {}
      }
    })
  }

  /** A cancelled prompt never settled: its process is wedged, so stop it and forget it. */
  private async dropWedgedProc(session: BridgeSession, settling: Promise<void>): Promise<void> {
    const wedged = session.proc
    if (wedged && !wedged.isClosed) {
      this.deps.procs.retire(wedged)
      try {
        await wedged.dispose()
      } catch {}
    } else if (wedged) {
      this.deps.procs.untrack(wedged)
    }
    session.proc = undefined
    session.acpSessionId = undefined
    if (session.settlingPrompt === settling) session.settlingPrompt = undefined
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled"): Promise<void> {
    const session = this.deps.sessions.get(sessionID)
    // An open agy question or permission request belongs to the turn being ended: withdraw it so it does not linger
    // in OpenCode, and answer agy (ACP requires `cancelled` for every pending permission request on cancel).
    for (const form of session?.openForms ?? []) form.abort()
    for (const permission of session?.openPermissions ?? []) permission.abort()
    if (!session?.activeTurn) return
    const turn = session.activeTurn
    // NOTE: do NOT detach the controller here — finishControllerWithError
    // detaches it itself after enqueueing the error + close. Detaching first
    // would orphan the stream: the error would sit in queued and any
    // reader would hang forever on a never-closing stream.
    failPendingCalls(turn, reason)

    if (session.proc && !session.proc.isClosed && session.acpSessionId) {
      try {
        await session.proc.cancel(session.acpSessionId)
      } catch {}
    }
    closeOpenBlocks(turn)
    finishUnconfirmedNativeTools(turn, "cancelled")
    finishControllerWithError(turn, new Error(reason))
    // A new prompt may have installed its own turn while the cancel was in flight: that one stays.
    if (session.activeTurn === turn) session.activeTurn = undefined
  }

  private finishTurnCleanStop(
    session: BridgeSession,
    turn: Turn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    settleTurnOutput(turn, text)
    emitTextBlock(turn, text, local)
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }
    emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: buildUsage(promptResult(turn)?.usage, session.lastContextUsed),
      ...meta,
    })
    closeTurnStream(turn)
    if (session.activeTurn === turn) {
      session.activeTurn = undefined
    }
  }

  async disposeAll(): Promise<void> {
    this.deps.markDisposed()
    const snapshot = [...this.deps.sessions.values()]
    for (const session of snapshot) {
      clearIdleTimer(session)
      // agy's open questions and permission requests cannot be answered once its process is gone: withdrawn.
      withdrawOpenAsks(session)
      if (session.activeTurn) {
        this.finishTurnCleanStop(
          session,
          session.activeTurn,
          "The plugin was reloaded (a file was saved), so its agy sessions were closed. Send another message to carry on; the earlier conversation is restored as text.",
          "plugin_unloaded",
          true,
        )
      }
    }
    const disposeJobs = snapshot.flatMap((session) => {
      const proc = session.proc
      if (!proc) return []
      const acpSid = session.acpSessionId
      this.deps.procs.markRetired(proc)
      session.proc = undefined
      session.acpSessionId = undefined
      if (!proc.isClosed && acpSid) {
        try {
          proc.notifyCancel(acpSid)
        } catch {}
      }
      this.deps.procs.untrack(proc)
      return [proc.dispose().catch(() => {})]
    })
    await Promise.allSettled(disposeJobs)
    const remaining = this.deps.procs.list()
    await Promise.allSettled(
      remaining.map(async (proc) => {
        this.deps.procs.markRetired(proc)
        try {
          await proc.dispose()
        } catch {}
      }),
    )
    this.deps.procs.clear()
    this.deps.sessions.clear()
    try {
      await this.deps.stopRelay()
    } catch {}
  }
}
