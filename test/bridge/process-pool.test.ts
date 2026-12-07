import { describe, expect, test } from "bun:test"
import { hasIdleProc, MAX_IDLE_PROC_MS, MAX_LIVE_PROCS, ProcessPool } from "../../src/bridge/process-pool.js"

const proc = (isClosed = false) => ({ isClosed }) as any

describe("the process pool's limits", () => {
  test("the live-process limit stays within 1..8 (default 4)", () => {
    expect(MAX_LIVE_PROCS).toBeGreaterThanOrEqual(1)
    expect(MAX_LIVE_PROCS).toBeLessThanOrEqual(8)
  })

  test("an idle process is released after 15 minutes", () => {
    expect(MAX_IDLE_PROC_MS).toBe(15 * 60 * 1000)
  })

  test("the pool is at its limit once the live-process limit is tracked", () => {
    const pool = new ProcessPool()
    for (let i = 0; i < MAX_LIVE_PROCS; i++) pool.track(proc())
    expect(pool.atLimit()).toBe(true)
  })
})

describe("which sessions count as idle", () => {
  test.each<{ name: string; session: Parameters<typeof hasIdleProc>[0]; idle: boolean }>([
    { name: "a live process with nothing in flight", session: { proc: proc() }, idle: true },
    { name: "no process", session: {}, idle: false },
    { name: "a closed process", session: { proc: proc(true) }, idle: false },
    { name: "an active turn", session: { proc: proc(), activeTurn: {} }, idle: false },
    { name: "a start in progress", session: { proc: proc(), startLock: {} }, idle: false },
    { name: "a foreground request", session: { proc: proc(), foregroundCount: 1 }, idle: false },
    { name: "a prompt still settling", session: { proc: proc(), settlingPrompt: {} }, idle: false },
  ])("$name: idle=$idle", ({ session, idle }) => {
    expect(hasIdleProc(session)).toBe(idle)
  })

  test("at the limit the least recently used idle session gives way", () => {
    const a = { proc: proc(), lastActivityAt: 5 }
    const b = { proc: proc(), lastActivityAt: 1 }
    const busy = { proc: proc(), activeTurn: {}, lastActivityAt: 0 }
    expect(new ProcessPool().leastRecentlyUsedIdle([a, b, busy])).toBe(b)
  })

  test("no session gives way when all are busy", () => {
    const busy = { proc: proc(), activeTurn: {}, lastActivityAt: 0 }
    expect(new ProcessPool().leastRecentlyUsedIdle([busy])).toBeUndefined()
  })
})

describe("retiring a process", () => {
  test("it is no longer counted", () => {
    const pool = new ProcessPool()
    const retired = proc()
    pool.track(retired)
    expect(pool.size).toBe(1)
    pool.retire(retired)
    expect(pool.size).toBe(0)
  })

  test("it is known to have been stopped on purpose", () => {
    const pool = new ProcessPool()
    const retired = proc()
    pool.track(retired)
    pool.retire(retired)
    expect(pool.isRetired(retired)).toBe(true)
  })
})
