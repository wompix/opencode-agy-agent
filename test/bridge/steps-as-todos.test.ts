import { describe, expect, test } from "bun:test"
import type { AcpSessionUpdate } from "../../src/acp/protocol.js"
import { onNativeToolUpdate } from "../../src/bridge/native-tools.js"
import { newTurn } from "../../src/bridge/stream.js"
import { buildDescriptors, mapNativeToolName, normalizeNativeToolInput } from "../../src/bridge/tools.js"

// agy 1.5.25's own step tracking, as recorded in F26.
const STEPS = {
  steps: [
    { status: "done", title: "Create a.txt" },
    { status: "in_progress", title: "Create b.txt" },
    { status: "pending", title: "Create c.txt" },
  ],
}

describe("agy's update_steps fills OpenCode's todo list (F26)", () => {
  test("it is shown as OpenCode's todowrite tool", () => {
    expect(mapNativeToolName("update_steps")).toBe("todowrite")
  })

  test("its steps become todos in OpenCode's shape, next to agy's own field", () => {
    expect(normalizeNativeToolInput("todowrite", STEPS)).toEqual({
      ...STEPS,
      todos: [
        { content: "Create a.txt", status: "completed" },
        { content: "Create b.txt", status: "in_progress" },
        { content: "Create c.txt", status: "pending" },
      ],
    })
  })

  test("unknown states count as pending, skipped as cancelled, and untitled steps are left out", () => {
    const input = { steps: [{ status: "weird", title: "A" }, { status: "skipped", title: "B" }, { status: "done" }] }
    expect((normalizeNativeToolInput("todowrite", input) as { todos: unknown }).todos).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "cancelled" },
    ])
  })

  test("a completed update_steps call reaches OpenCode as a completed todowrite call with the todos as input", () => {
    const turn = newTurn()
    const base = { toolCallId: "s1", name: "update_steps", kind: "other", rawInput: STEPS }
    onNativeToolUpdate(
      turn,
      { ...base, sessionUpdate: "tool_call", status: "in_progress" } as AcpSessionUpdate,
      () => {},
    )
    onNativeToolUpdate(
      turn,
      { ...base, sessionUpdate: "tool_call_update", status: "completed" } as AcpSessionUpdate,
      () => {},
    )
    const call = turn.queued.find((part) => part.type === "tool-call")
    const result = turn.queued.find((part) => part.type === "tool-result")
    expect(call?.type === "tool-call" && call.toolName).toBe("todowrite")
    expect(call?.type === "tool-call" && JSON.parse(call.input).todos).toHaveLength(3)
    expect(result?.type === "tool-result" && [result.toolName, result.isError]).toEqual(["todowrite", false])
  })

  test("the relay does not offer OpenCode's own todowrite to agy", () => {
    const { mcpDescriptors } = buildDescriptors(
      { todowrite: { description: "todos", input: {} }, webfetch: { description: "fetch", input: {} } },
      false,
    )
    expect(mcpDescriptors.map((d) => d.name)).toEqual(["webfetch"])
  })
})
