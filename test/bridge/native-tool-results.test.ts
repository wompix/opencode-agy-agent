import { describe, expect, test } from "bun:test"
import type { AcpSessionUpdate } from "../../src/acp/protocol.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

/** One turn in which agy sends `updates` while it works: the call and result parts OpenCode would see. */
async function streamToolUpdates(updates: readonly AcpSessionUpdate[]) {
  const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
    createProc: (options) =>
      fakeAcpProcess(
        {
          prompt: ({ sid, proc }) => {
            for (const update of updates) proc.emitUpdate(update, sid)
            return { stopReason: "end_turn" }
          },
        },
        options,
      ),
  })
  try {
    const parts = await runTurn(bridge, "gemini-4-neon", "ses-native-tools", "Check the tool result")
    return {
      calls: parts.filter((p) => p.type === "tool-call"),
      results: parts.filter((p) => p.type === "tool-result"),
      end: partsOutcome(parts).at(-1),
    }
  } finally {
    await bridge.disposeAll()
  }
}

describe("a tool agy runs itself is shown as one card, call then result", () => {
  test("the call and its result share the tool name, and the call is marked as run by the provider", async () => {
    // OpenCode pairs a tool-result to its tool-call by name; a rename between them leaves the call without a result.
    const { calls, results } = await streamToolUpdates([
      {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        name: "bash",
        rawInput: { command: "ls" },
        status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        name: "bash",
        status: "completed",
        content: [{ type: "text", text: "ok" }],
      },
    ])
    expect(calls.map((p) => [p.toolCallId, p.toolName, p.providerExecuted])).toEqual([["c1", "bash", true]])
    expect(results.map((p) => [p.toolCallId, p.toolName, p.result, p.isError])).toEqual([["c1", "bash", "ok", false]])
  })

  test("a terminal update that omits or changes the name keeps the announced one", async () => {
    const { calls, results } = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "t-read", name: "read_file", status: "pending" },
      { sessionUpdate: "tool_call", toolCallId: "t-run", name: "run_command", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "t-read", status: "completed", rawOutput: "file text" },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "t-run",
        name: "execute",
        status: "failed",
        rawOutput: "command failed",
      },
    ])
    expect(calls.map((p) => [p.toolCallId, p.toolName])).toEqual([
      ["t-read", "read"],
      ["t-run", "bash"],
    ])
    expect(results.map((p) => [p.toolCallId, p.toolName, p.result, p.isError])).toEqual([
      ["t-read", "read", "file text", false],
      ["t-run", "bash", "command failed", true],
    ])
  })

  test("an initial call that already reports a terminal status carries its result", async () => {
    const { results } = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", kind: "read", status: "completed", rawOutput: "file text" },
    ])
    expect(results).toMatchObject([{ toolCallId: "read", toolName: "read", result: "file text", isError: false }])
  })

  test("a tool still unfinished when the turn ends is marked unknown, under its original name", async () => {
    const { results, end } = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "in_progress", kind: "execute" },
    ])
    expect(results).toMatchObject([
      { toolCallId: "run", toolName: "bash", result: { status: "unknown" }, isError: true },
    ])
    expect(end).toEqual(["finish", "stop"])
  })
})
