import { describe, expect, test } from "bun:test"
import type { AcpSessionUpdate } from "../../src/acp/protocol.js"
import type { BridgeSession } from "../../src/bridge/session.js"
import { TurnEvents, type TurnEventsDeps } from "../../src/bridge/turn-events.js"

/** A bridge that only records which update kinds it was told about; no process, turn output or agy is involved. */
function setup() {
  const kinds: string[] = []
  const deps = {
    noteUpdateKind: (kind: string) => kinds.push(kind),
    diag: () => {},
  } as unknown as TurnEventsDeps
  // A non-text chunk never reaches the stream, so the turn only needs to look active.
  const session = { activeTurn: { state: { phase: "running" } } } as unknown as BridgeSession
  const events = new TurnEvents(deps)
  // Content is typed as text only; agy could send anything, which is the point of these tests.
  const send = (update: { sessionUpdate: string; content?: unknown }) =>
    events.handleAcpUpdate(session, update as AcpSessionUpdate)
  return { kinds, send }
}

describe("message and thought chunks that are not text", () => {
  test("an image chunk is noted by kind and content type, never by content", () => {
    const { kinds, send } = setup()
    send({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "SECRET-BASE64", mimeType: "image/png" },
    })
    expect(kinds).toEqual(["agent_message_chunk", "agent_message_chunk with image content (not shown)"])
    expect(kinds.join(" ")).not.toContain("SECRET")
  })

  test("a thought chunk with a resource link is noted too", () => {
    const { kinds, send } = setup()
    send({ sessionUpdate: "agent_thought_chunk", content: { type: "resource_link", uri: "file:///secret" } })
    expect(kinds).toContain("agent_thought_chunk with resource_link content (not shown)")
    expect(kinds.join(" ")).not.toContain("secret")
  })

  test("a very long content type is cut", () => {
    const { kinds, send } = setup()
    send({ sessionUpdate: "agent_message_chunk", content: { type: "x".repeat(500) } })
    expect(kinds[1]?.length).toBeLessThan(100)
  })

  test("a text chunk or content without a type is not noted", () => {
    const { kinds, send } = setup()
    send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } })
    send({ sessionUpdate: "agent_message_chunk", content: {} })
    send({ sessionUpdate: "agent_message_chunk" })
    expect(kinds.filter((k) => k.includes("not shown"))).toEqual([])
  })
})
