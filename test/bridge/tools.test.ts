import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { flushToolCalls } from "../../src/bridge/relay-calls.js"
import { fakeBridgeContext, readStreamParts } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

describe("relayed OpenCode tool calls when agy's prompt settles", () => {
  test.each([0, 1, 2])(
    "rejects late and %i queued relay calls after ACP settles while preserving dispatched results",
    async (count) => {
      const proc = fakeAcpProcess({ sessionId: "acp-relay", prompt: "defer" })
      const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
        createProc: () => proc,
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": "relay-test" }
      const user = { role: "user", content: [{ type: "text", text: "Run tools" }] }
      const firstStream = (await lm.doStream({ prompt: [user], headers } as any)).stream
      const session = (bridge as any).sessions.get("relay-test")
      const turn = session.activeTurn
      const first = (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
      flushToolCalls(turn)
      const firstParts = await readStreamParts(firstStream)
      const call = firstParts.find((p) => p.type === "tool-call")
      const abort = new AbortController()
      const queuedResults: any[] = []
      const queued = Array.from({ length: count }, () =>
        (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, abort.signal).then((result: any) => {
          queuedResults.push(result)
        }),
      )
      proc.resolvePrompt({ stopReason: "end_turn" })
      await Promise.resolve()
      await Promise.resolve()
      let lateResult: any
      const late = (bridge as any)
        .handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
        .then((result: any) => {
          lateResult = result
        })
      await Promise.resolve()
      await Promise.resolve()
      try {
        expect(queuedResults.map((result) => result.isError)).toEqual(Array(count).fill(true))
        expect(lateResult?.isError).toBe(true)
        expect(turn.awaitingOpenCode.size).toBe(1)
        abort.abort()
        await Promise.all(queued)
        await late
        const next = await readStreamParts(
          (
            await lm.doStream({
              prompt: [
                user,
                {
                  role: "tool",
                  content: [
                    {
                      type: "tool-result",
                      toolCallId: call.toolCallId,
                      toolName: "execute",
                      output: { type: "text", value: "actual result" },
                    },
                  ],
                },
              ],
              headers,
            } as any)
          ).stream,
        )
        expect(await first).toEqual({ content: [{ type: "text", text: "actual result" }], isError: false })
        expect(next.filter((p) => p.type === "tool-call")).toHaveLength(0)
        expect(next.at(-1)?.finishReason?.unified).toBe("stop")
      } finally {
        await bridge.disposeAll()
      }
    },
  )
})
