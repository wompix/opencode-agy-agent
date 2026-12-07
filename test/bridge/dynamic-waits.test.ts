import { describe, expect, test } from "bun:test"
import { Effect, Queue, Stream } from "effect"
import type { AcpSessionUpdate } from "../../src/acp/protocol.js"
import { askForm, formDepsFrom } from "../../src/bridge/forms.js"
import { onNativeToolUpdate } from "../../src/bridge/native-tools.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { noteRelayAnnounced, relayToolCall } from "../../src/bridge/relay-calls.js"
import { newTurn, type Turn } from "../../src/bridge/stream.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"

/** A turn whose step is open: parts OpenCode would read are collected in `parts`. */
function openTurn(): { turn: Turn; parts: any[] } {
  const turn = newTurn()
  const parts: any[] = []
  turn.controller = { enqueue: (part: any) => parts.push(part), close: () => {} } as any
  turn.state = { phase: "running" }
  return { turn, parts }
}

const relayed = (parts: any[]) => parts.filter((p) => p.type === "tool-call").map((p) => p.toolName)
const signal = () => new AbortController().signal

describe("relayed calls go out when every call agy announced has arrived, not after a timer", () => {
  test("a single call with nothing else announced goes out at once", () => {
    const { turn, parts } = openTurn()
    void relayToolCall(turn, "webfetch", "webfetch", {}, signal())
    expect(relayed(parts)).toEqual(["webfetch"])
  })

  test("two calls agy announced together share one step: the first waits for the second", () => {
    const { turn, parts } = openTurn()
    noteRelayAnnounced(turn, "a", "mcp_oc_webfetch")
    noteRelayAnnounced(turn, "b", "mcp_oc_skill")
    void relayToolCall(turn, "webfetch", "webfetch", {}, signal())
    expect(relayed(parts)).toEqual([])
    void relayToolCall(turn, "skill", "skill", {}, signal())
    expect(relayed(parts)).toEqual(["webfetch", "skill"])
  })

  test("an announced call that ends without reaching the relay releases the others", () => {
    const { turn, parts } = openTurn()
    const announce = (id: string) =>
      onNativeToolUpdate(
        turn,
        { sessionUpdate: "tool_call", toolCallId: id, name: "mcp_oc_skill" } as AcpSessionUpdate,
        () => {},
      )
    announce("a")
    announce("b")
    void relayToolCall(turn, "skill", "skill", {}, signal())
    expect(relayed(parts)).toEqual([])
    onNativeToolUpdate(
      turn,
      { sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" } as AcpSessionUpdate,
      () => {},
    )
    expect(relayed(parts)).toEqual(["skill"])
  })

  test("a relayed call already over at its first update is not waited for (it never reaches the relay)", () => {
    const { turn, parts } = openTurn()
    onNativeToolUpdate(
      turn,
      { sessionUpdate: "tool_call", toolCallId: "refused", name: "mcp_oc_skill", status: "failed" } as AcpSessionUpdate,
      () => {},
    )
    onNativeToolUpdate(
      turn,
      { sessionUpdate: "tool_call", toolCallId: "b", name: "mcp_oc_webfetch" } as AcpSessionUpdate,
      () => {},
    )
    void relayToolCall(turn, "webfetch", "webfetch", {}, signal())
    expect(relayed(parts)).toEqual(["webfetch"])
  })

  test("a call that arrives before its announcement is read is not waited for twice", () => {
    const { turn, parts } = openTurn()
    void relayToolCall(turn, "skill", "skill", {}, signal())
    expect(relayed(parts)).toEqual(["skill"])
    noteRelayAnnounced(turn, "late", "mcp_oc_skill")
    expect(turn.relayAnnounced.size).toBe(0)
  })
})

describe("a permission request finds its tool row from OpenCode's event, not by polling", () => {
  function rig() {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir") as any
    const session = bridge.getOrCreateSession("s")
    const { turn } = openTurn()
    turn.liveTools.set("call_1", "read")
    session.activeTurn = turn
    return { bridge, turn }
  }

  test("before OpenCode has reported any row, nothing is waited for", async () => {
    const { bridge } = rig()
    expect(await bridge.toolRowOf("s", "call_1")).toBeUndefined()
  })

  test("a row OpenCode already reported is used at once", async () => {
    const { bridge } = rig()
    bridge.noteToolRow("s", "call_1", "msg_1")
    expect(await bridge.toolRowOf("s", "call_1")).toEqual({ type: "tool", messageID: "msg_1", id: "call_1" })
  })

  test("a request asked before the report gets it the moment it arrives", async () => {
    const { bridge } = rig()
    bridge.noteToolRow("s", "other", "msg_0") // events are flowing
    const pending = bridge.toolRowOf("s", "call_1")
    bridge.noteToolRow("s", "call_1", "msg_2")
    expect(await pending).toEqual({ type: "tool", messageID: "msg_2", id: "call_1" })
  })

  test("a step that ends stops the wait", async () => {
    const { bridge, turn } = rig()
    bridge.noteToolRow("s", "other", "msg_0")
    const pending = bridge.toolRowOf("s", "call_1")
    const { detachController } = await import("../../src/bridge/stream.js")
    detachController(turn)
    expect(await pending).toBeUndefined()
  })
})

describe("a form's wait leaves nothing behind and never spins", () => {
  const formSession = (state: () => any, cancelled: string[]) =>
    ({
      form: {
        create: () => Effect.succeed({ id: "frm_1" }),
        get: () => Effect.sync(() => ({ state: state() })),
        cancel: (input: any) => Effect.sync(() => void cancelled.push(input.formID)),
      },
    }) as any

  test("an answered form stops its event listener", async () => {
    let listenerStopped = false
    const deps = {
      create: async () => ({ id: "frm_1" }),
      state: async () => ({ status: "answered", answer: { pick: "yes" } }) as const,
      cancel: async () => {},
      changed: (_ref: any, stop: AbortSignal) =>
        new Promise<boolean>((resolve) =>
          stop.addEventListener("abort", () => {
            listenerStopped = true
            resolve(false)
          }),
        ),
    }
    expect(await askForm(deps, { sessionID: "s", title: "t", fields: [] })).toEqual({ pick: "yes" })
    expect(listenerStopped).toBe(true)
  })

  test("an event stream that ends without an answer cancels the form instead of asking for its state again", async () => {
    let reads = 0
    const cancelled: string[] = []
    const events = { subscribe: () => Stream.empty } as any
    const deps = formDepsFrom(
      formSession(() => {
        reads++
        return { status: "pending" }
      }, cancelled),
      undefined,
      events,
    )!
    expect(await askForm(deps, { sessionID: "s", title: "t", fields: [] })).toBeUndefined()
    expect(reads).toBe(1)
    expect(cancelled).toEqual(["frm_1"])
  })
})

describe("a form's answer is picked up from OpenCode's event, not by polling", () => {
  test("the answer is read when form.replied arrives for that form", async () => {
    let state: any = { status: "pending" }
    let publish: (event: any) => void = () => {}
    const events = {
      subscribe: () =>
        Stream.callback<any>((queue) =>
          Effect.sync(() => {
            publish = (event) => Queue.offerUnsafe(queue, event)
          }),
        ),
    } as any
    const session = {
      form: {
        create: () => Effect.succeed({ id: "frm_1" }),
        get: () => Effect.sync(() => ({ state })),
        cancel: () => Effect.void,
      },
    } as any
    const deps = formDepsFrom(session, undefined, events)!
    const answer = askForm(deps, { sessionID: "s", title: "t", fields: [] })
    await new Promise((resolve) => setImmediate(resolve))
    state = { status: "answered", answer: { pick: "yes" } }
    publish({ type: "form.replied", data: { id: "frm_1", sessionID: "s" } })
    expect(await answer).toEqual({ pick: "yes" })
  })
})

describe("agy's question is tied to its own ask_question call", () => {
  const { relayQuestion } = require("../../src/bridge/relay-calls.js")
  function withOpenCalls() {
    const { turn } = openTurn()
    const start = (id: string, name: string, rawInput: unknown) =>
      onNativeToolUpdate(
        turn,
        { sessionUpdate: "tool_call", toolCallId: id, name, kind: "other", rawInput } as AcpSessionUpdate,
        () => {},
      )
    start("grep", "run_command", { CommandLine: "grep -rn ask_question src" })
    start("ask", "ask_question", { questions: [{ question: 'Which "flavour"?\nPick one' }] })
    return turn
  }

  test("found by its question text, even with quotes and line breaks", () => {
    const turn = withOpenCalls()
    relayQuestion(turn, [{ question: 'Which "flavour"?\nPick one', header: "x", options: [] }], undefined)
    const call = [...turn.awaitingOpenCode.values()][0]
    expect(call.nativeToolCallId).toBe("ask")
  })

  test("found by its name when the text does not match, never by a command that mentions it", () => {
    const turn = withOpenCalls()
    relayQuestion(turn, [{ question: "something else", header: "x", options: [] }], undefined)
    expect([...turn.awaitingOpenCode.values()][0].nativeToolCallId).toBe("ask")
  })
})
