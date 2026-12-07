import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { newTurn } from "../../src/bridge/stream.js"
import { fakeBridgeContext, partsOutcome, readStreamParts } from "../helpers/bridge-context.js"

const bridgeOf = () => new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir") as any

const bareTurn = (): any => ({ ...newTurn(), state: { phase: "running" } })

const runningCommand = {
  sessionUpdate: "tool_call",
  toolCallId: "native-1",
  name: "run_command",
  kind: "execute",
  status: "in_progress",
  rawInput: { CommandLine: "sleep 60" },
}

/** A conversation whose live turn is bound to a stream, with agy running one command. */
function turnRunningCommand(bridge: any, sessionID: string, turn = bareTurn()) {
  const session = bridge.getOrCreateSession(sessionID)
  const stream = bridge.createBoundStream(session, turn, undefined, () => {})
  session.activeTurn = turn
  bridge.handleAcpUpdate(session, runningCommand)
  return { session, stream }
}

describe("an interrupt (Esc or a superseding prompt)", () => {
  test("ends only the turn it was for, not a newer one installed meanwhile", async () => {
    const bridge = bridgeOf()
    const oldTurn = bareTurn()
    const newTurn = bareTurn()
    const { session } = turnRunningCommand(bridge, "interrupt-race", oldTurn)
    session.acpSessionId = "acp-1"
    session.proc = {
      isClosed: false,
      // A new prompt's turn is installed while the cancel for the old one is in flight.
      cancel: async () => {
        session.activeTurn = newTurn
        return true
      },
    }
    await bridge.handleInterrupt("interrupt-race", "Superseded by new prompt")
    expect(session.activeTurn).toBe(newTurn)
  })

  test("marks agy's still-running tool calls cancelled before ending the turn", async () => {
    const bridge = bridgeOf()
    const { stream } = turnRunningCommand(bridge, "interrupt-tools")
    await bridge.handleInterrupt("interrupt-tools", "Interrupted by user")
    const parts = await readStreamParts(stream)
    const outcome = partsOutcome(parts).map(([type]) => type)
    expect(parts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: "native-1",
      result: { status: "cancelled" },
    })
    expect(outcome.indexOf("tool-result")).toBeLessThan(outcome.indexOf("error"))
  })
})

describe("the plugin unloading mid-turn", () => {
  test("ends the stream cleanly as plugin_unloaded and fails what OpenCode was still waiting for", async () => {
    const bridge = bridgeOf()
    let answered!: (result: any) => void
    const unanswered = new Promise<any>((resolve) => {
      answered = resolve
    })
    const turn = bareTurn()
    turn.awaitingOpenCode.set("call-1", {
      toolCallId: "call-1",
      mcpName: "mcp_oc_execute",
      openCodeToolName: "mcp_oc_execute",
      args: {},
      emittedToOpenCode: false,
      resolved: false,
      resolve: answered,
    })
    const { stream } = turnRunningCommand(bridge, "sess-active", turn)

    const reading = readStreamParts(stream)
    await bridge.disposeAll()
    const parts = await reading

    expect({
      relayAnswer: (await unanswered).isError,
      error: parts.some((p) => p.type === "error"),
      finish: parts.find((p) => p.type === "finish")?.finishReason,
    }).toEqual({ relayAnswer: true, error: false, finish: { unified: "stop", raw: "plugin_unloaded" } })
    expect(parts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: "native-1",
      toolName: "bash",
      result: { status: "unknown" },
      isError: true,
    })
  })
})
