import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

/** One turn in which agy stops for `stopReason`: how the OpenCode step finished, and what was said about it. */
async function turnStoppedFor(stopReason: string) {
  const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
    createProc: () => fakeAcpProcess({ prompt: async () => ({ stopReason }) }),
  })
  const parts = await runTurn(bridge, "gemini-4-neon", `stop-${stopReason}`, "go")
  await bridge.disposeAll()
  return {
    finish: parts.find((p) => p.type === "finish")?.finishReason,
    said: parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join(""),
  }
}

describe("how agy's stop reasons finish the OpenCode step", () => {
  test("a normal end is a plain stop that says nothing", async () => {
    expect(await turnStoppedFor("end_turn")).toEqual({ finish: { unified: "stop", raw: "end_turn" }, said: "" })
  })

  // Never "length" (OpenCode then continues on its own with a message nobody typed) and never "content-filter" (a
  // failure OpenCode may retry): either would send agy a turn no person asked for.
  test.each([
    { stopReason: "max_tokens", mention: "output limit" },
    { stopReason: "max_turn_requests", mention: "model requests" },
    { stopReason: "refusal", mention: "declined" },
  ])("$stopReason finishes as 'other', keeps the raw reason, and says why", async ({ stopReason, mention }) => {
    const { finish, said } = await turnStoppedFor(stopReason)
    expect(finish).toEqual({ unified: "other", raw: stopReason })
    expect(said).toContain(mention)
  })
})
