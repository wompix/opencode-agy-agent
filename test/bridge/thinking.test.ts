import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

const thought = (text: string) => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } })
const message = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const toolStep = (status: string) => ({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status })
const toolCall = {
  sessionUpdate: "tool_call",
  toolCallId: "call-1",
  kind: "read",
  title: "Read a.txt",
  status: "pending",
}

/** The parts of one turn in which agy sends `updates` in order, then ends. */
async function turnWith(updates: readonly unknown[]) {
  const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
    createProc: (options: any) =>
      fakeAcpProcess(
        {
          sessionId: "acp-thought-1",
          prompt: ({ sid }) => {
            for (const update of updates) options.onUpdate?.(sid, update)
            return { stopReason: "end_turn" }
          },
        },
        options,
      ),
  })
  const parts = await runTurn(bridge, "claude-sonnet-5-5", "ses-thought", "think")
  await bridge.disposeAll()
  return parts
}

/** The turn's parts reduced to blocks in order: reasoning/text with their joined deltas, and tool calls. */
function blocks(parts: readonly any[]) {
  const out: Array<{ kind: string; text?: string }> = []
  const open = new Map<string, { kind: string; text: string }>()
  const stray: string[] = []
  const onBlock: Record<string, (p: any, kind: string) => void> = {
    start: (p, kind) => {
      const block = { kind, text: "" }
      open.set(p.id, block)
      out.push(block)
    },
    delta: (p) => {
      const block = open.get(p.id)
      if (block) block.text += p.delta
      else stray.push(p.id)
    },
    end: (p) => {
      if (!open.delete(p.id)) stray.push(p.id)
    },
  }
  for (const p of parts) {
    const [kind, phase] = p.type.split("-")
    if (kind === "reasoning" || kind === "text") onBlock[phase]?.(p, kind)
    if (p.type === "tool-call") {
      // A block left open across a tool call would put later thinking before the call in OpenCode's view.
      if (open.size > 0) stray.push(p.toolCallId)
      out.push({ kind: "tool" })
    }
  }
  expect({ stray, stillOpen: open.size }).toEqual({ stray: [], stillOpen: 0 })
  return out
}

describe("agy's thinking summaries (agent_thought_chunk)", () => {
  test("Claude-style streamed fragments become one reasoning block before the answer", async () => {
    const parts = await turnWith([
      thought("I'm working out"),
      thought(" how many trailing zeros"),
      thought(" n! needs.\n\n"),
      message("8120"),
      message("\n1142"),
    ])
    expect(blocks(parts)).toEqual([
      { kind: "reasoning", text: "I'm working out how many trailing zeros n! needs.\n\n" },
      { kind: "text", text: "8120\n1142" },
    ])
  })

  test("Gemini-style paragraph summaries join into one block, an empty chunk ignored", async () => {
    const parts = await turnWith([
      thought("Factorial trailing zeros follow Legendre's formula.\n\n"),
      thought(""),
      thought("Computing the sum at 8100 yields 2022 zeros.\n\n"),
      message("8120"),
    ])
    expect(blocks(parts)).toEqual([
      {
        kind: "reasoning",
        text: "Factorial trailing zeros follow Legendre's formula.\n\nComputing the sum at 8100 yields 2022 zeros.\n\n",
      },
      { kind: "text", text: "8120" },
    ])
  })

  test("thinking, tool call, more thinking, text: blocks stay in order and close before the tool", async () => {
    const parts = await turnWith([
      thought("Need to look at the file."),
      toolCall,
      toolStep("completed"),
      thought("The file says hello."),
      message("It says hello."),
      thought("Double-checking."),
      message(" Done."),
    ])
    expect(blocks(parts)).toEqual([
      { kind: "reasoning", text: "Need to look at the file." },
      { kind: "tool" },
      { kind: "reasoning", text: "The file says hello." },
      { kind: "text", text: "It says hello." },
      { kind: "reasoning", text: "Double-checking." },
      { kind: "text", text: " Done." },
    ])
  })

  test("a turn that ends while thinking still closes the reasoning block", async () => {
    const parts = await turnWith([thought("Only thinking, no answer.")])
    expect(blocks(parts)).toEqual([{ kind: "reasoning", text: "Only thinking, no answer." }])
  })
})
