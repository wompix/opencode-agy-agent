import { describe, expect, test } from "bun:test"
import { applyRetryPolicy } from "../../src/bridge/access.js"

const ACP = "antigravity"

/** What the host reads back after it hands the retry hook an event: the (possibly cleared) decision. */
function decisionAfterHook(over: { providerID?: string; error?: any; decision?: any } = {}) {
  const event = {
    model: { providerID: over.providerID ?? ACP },
    error: over.error ?? { type: "unknown", message: "boom" },
    decision: over.decision ?? { retry: true, delay: 2000 },
  }
  applyRetryPolicy(event as any)
  return event.decision
}

describe("the retry hook clears every Antigravity retry (ban-safety: nobody resends a prompt unasked)", () => {
  // The exact shape OpenCode hands the hook when it plans to retry.
  test.each([
    { name: "an access-denied error", error: { status: 403, message: "PERMISSION_DENIED" } },
    { name: "quota exhaustion", error: { status: 429, message: "RESOURCE_EXHAUSTED" } },
    { name: "an agy crash", error: { message: "agy acp exited unexpectedly (code=1)" } },
    { name: "a dropped connection", error: { message: "socket hang up" } },
    { name: "a server error", error: { status: 503 } },
  ])("clears a scheduled retry for $name", ({ error }) => {
    expect(decisionAfterHook({ error })).toEqual({ retry: false })
  })
})

describe("the retry hook leaves other providers alone (fail-open, never fail-closed)", () => {
  // If the host cannot attribute the event to us, we must not silence another provider's retry. This is why the hook
  // is registered unscoped.
  test("ignores events for other providers", () => {
    const decision = decisionAfterHook({
      providerID: "anthropic",
      error: { status: 403, message: "PERMISSION_DENIED" },
    })
    expect(decision).toEqual({ retry: true, delay: 2000 })
  })

  test("treats a missing model ref as not-ours rather than blocking", () => {
    const event: any = { model: undefined, error: { status: 403 }, decision: { retry: true, delay: 1000 } }
    applyRetryPolicy(event)
    expect(event.decision).toEqual({ retry: true, delay: 1000 })
  })
})
