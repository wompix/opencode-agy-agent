// The live `agy acp` processes: how many may run, which one gives way, and which were stopped on purpose.
// Never: starts or stops a process itself; the manager does, and reports it here.
// Invariants: at most MAX_LIVE_PROCS live processes; only an idle process (nothing in flight) is ever chosen to go; a
// process stopped on purpose is never reported as a crash.
import type { AcpProcess } from "../acp/process.js"

/**
 * How long a process may sit with no turn before it is released, counted from when OpenCode reports the session idle
 * (registry.ts, `noteExecutionEnded`). The session's agy id is kept, so the next turn resumes the same conversation.
 */
export const MAX_IDLE_PROC_MS = 15 * 60 * 1000

/**
 * Hard ceiling on live `agy acp` children. Idle release waits 15 minutes, so a burst of sessions can still open more
 * processes than it reclaims. It is also the backstop should OpenCode's execution events ever not arrive. Each child holds a pipe and a subprocess, and many concurrent sessions from one machine
 * is the shape Google's abuse detection treats as automation; one interactive user should never need this many.
 * Default 4; `OPENCODE_AGY_MAX_PROCS` is clamped to 1..8 so it can never be set to a shape that looks like
 * automation.
 */
export const MAX_LIVE_PROCS = (() => {
  const n = Number.parseInt(process.env.OPENCODE_AGY_MAX_PROCS ?? "", 10)
  return Number.isFinite(n) ? Math.min(8, Math.max(1, n)) : 4
})()

/** What the pool needs to know about a session to judge its process. */
export interface PoolSession {
  readonly proc?: AcpProcess
  readonly activeTurn?: unknown
  readonly startLock?: unknown
  readonly foregroundCount?: number
  readonly settlingPrompt?: unknown
  readonly lastActivityAt?: number
}

/** A live process with nothing in flight: releasing it disturbs no turn, and resume restores it later. */
export function hasIdleProc(s: PoolSession): boolean {
  return (
    s.proc !== undefined &&
    !s.proc.isClosed &&
    !s.activeTurn &&
    !s.startLock &&
    (s.foregroundCount ?? 0) === 0 &&
    !s.settlingPrompt
  )
}

export class ProcessPool {
  private readonly live = new Set<AcpProcess>()
  private readonly retired = new WeakSet<AcpProcess>()

  get size(): number {
    return this.live.size
  }

  has(proc: AcpProcess): boolean {
    return this.live.has(proc)
  }

  list(): AcpProcess[] {
    return [...this.live]
  }

  track(proc: AcpProcess): void {
    this.live.add(proc)
  }

  untrack(proc: AcpProcess): void {
    this.live.delete(proc)
  }

  clear(): void {
    this.live.clear()
  }

  /** Marks a process as stopped on purpose, so its exit is not treated as a crash. */
  markRetired(proc: AcpProcess): void {
    this.retired.add(proc)
  }

  /** Stopped on purpose and no longer counted. */
  retire(proc: AcpProcess): void {
    this.markRetired(proc)
    this.untrack(proc)
  }

  isRetired(proc: AcpProcess): boolean {
    return this.retired.has(proc)
  }

  atLimit(): boolean {
    return this.live.size >= MAX_LIVE_PROCS
  }

  /** The least recently used session with an idle process, or undefined when every process is busy. */
  leastRecentlyUsedIdle<S extends PoolSession>(sessions: Iterable<S>): S | undefined {
    let victim: S | undefined
    for (const s of sessions) {
      if (!hasIdleProc(s)) continue
      if (!victim || (s.lastActivityAt ?? 0) < (victim.lastActivityAt ?? 0)) victim = s
    }
    return victim
  }
}
