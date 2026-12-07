import type { LanguageModelV3FinishReason } from "@ai-sdk/provider"
import type { McpCallToolResult } from "../mcp-relay.js"
import { ACP_PROVIDER_ID } from "../prompt/history.js"
import type { OpenCodeQuestion } from "../prompt/question-tool.js"
import {
  buildUsage,
  closeOpenBlocks,
  detachController,
  emitPart,
  type PendingMcpCall,
  promptIsOver,
  settleNativeToolForUserInput,
  type Turn,
} from "./stream.js"
import { OPENCODE_QUESTION_TOOL } from "./tools.js"

/**
 * Calls from agy to OpenCode's tools (over the MCP relay) inside a running turn. Each call waits as a pending entry,
 * goes out to OpenCode as a tool call that ends the current step, and is answered when OpenCode sends the results back
 * as the next request (`answerDispatchedCalls`).
 */

/** Queues one relayed tool call in the turn; resolves with OpenCode's result, or an error when `signal` aborts. */
export function relayToolCall(
  turn: Turn,
  mcpToolName: string,
  openCodeToolName: string,
  args: unknown,
  signal: AbortSignal,
): Promise<McpCallToolResult> {
  const toolCallId = `oc_relay_${++turn.seq}_${Math.random().toString(36).slice(2, 8)}`

  return new Promise<McpCallToolResult>((resolve) => {
    const entry: PendingMcpCall = { toolCallId, mcpName: mcpToolName, openCodeToolName, args, resolve, ...UNSENT }
    turn.awaitingOpenCode.set(toolCallId, entry)

    const onAbort = () => {
      if (entry.resolved) return
      Object.assign(entry, { resolved: true, abortCleanup: undefined })
      turn.awaitingOpenCode.delete(toolCallId)
      resolve(ABORTED_BY_HOST)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    entry.abortCleanup = () => signal.removeEventListener("abort", onAbort)

    consumeAnnouncement(turn, mcpToolName)
    flushWhenAllArrived(turn)
  })
}

/** A call nobody has shown to OpenCode or answered yet. */
const UNSENT = { emittedToOpenCode: false, resolved: false } as const

const ABORTED_BY_HOST: McpCallToolResult = {
  content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
  isError: true,
}

/**
 * WORKAROUND (D13): asks agy's questions through OpenCode's own `question` tool, emitted as a tool call in the running
 * turn. `result` resolves with the tool's result; `toolCallId` finds the call OpenCode stores. The call is tied to
 * agy's open `ask_question` call, so that call can be shown as settled while the person answers.
 */
export function relayQuestion(
  turn: Turn,
  questions: readonly OpenCodeQuestion[],
  toolCallIdHint: string | undefined,
): { readonly toolCallId: string; readonly result: Promise<McpCallToolResult> } {
  // agy's open ask_question call: the id agy gave, else the open call naming the question or the tool. Never an
  // unrelated tool: closing the wrong call would invent its result.
  const open = [...turn.liveTools.keys()]
  const firstQuestion = questions[0]?.question
  const nativeToolCallId =
    toolCallIdHint && turn.liveTools.has(toolCallIdHint)
      ? toolCallIdHint
      : (open.find((id) => firstQuestion && turn.toolTexts?.get(id)?.includes(firstQuestion)) ??
        // Only a call named ask_question; never one that merely mentions it (a command grepping for it).
        open.find((id) => /ask_question/i.test(turn.toolTexts?.get(id)?.split("\n", 1)[0] ?? "")))
  const toolCallId = `oc_question_${++turn.seq}_${Math.random().toString(36).slice(2, 8)}`
  const result = new Promise<McpCallToolResult>((resolve) => {
    turn.awaitingOpenCode.set(toolCallId, {
      toolCallId,
      mcpName: OPENCODE_QUESTION_TOOL,
      openCodeToolName: OPENCODE_QUESTION_TOOL,
      args: { questions },
      emittedToOpenCode: false,
      resolved: false,
      resolve,
      userQuestion: true,
      nativeToolCallId,
    })
    flushWhenAllArrived(turn)
  })
  return { toolCallId, result }
}

/**
 * agy announced a call to one of OpenCode's tools (`mcp_oc_<tool>`, F25); the call itself reaches the relay moments
 * later. A call that already arrived (its announcement was read late) consumes the announcement instead.
 */
export function noteRelayAnnounced(turn: Turn, agyCallId: string, name: string): void {
  if (turn.relayUnmatched > 0) {
    turn.relayUnmatched--
    return
  }
  turn.relayAnnounced.set(agyCallId, name)
}

/** An announced call ended without reaching the relay (refused or failed): calls waiting for it can go out. */
export function noteRelayAnnouncementEnded(turn: Turn, agyCallId: string): void {
  if (turn.relayAnnounced.delete(agyCallId)) flushWhenAllArrived(turn)
}

/**
 * Sends the queued calls as soon as every call agy announced has arrived, so calls agy makes together go out in one
 * step without waiting on a timer. With none outstanding (agy's usual one call at a time) they go out at once.
 */
export function flushWhenAllArrived(turn: Turn): void {
  if (turn.relayAnnounced.size === 0) flushToolCalls(turn)
}

/** The announcement an arriving call answers: the oldest with its name, else the oldest at all; else none yet. */
function consumeAnnouncement(turn: Turn, mcpToolName: string): void {
  const wanted = `mcp_oc_${mcpToolName}`
  const match =
    [...turn.relayAnnounced].find(([, name]) => name === wanted)?.[0] ?? turn.relayAnnounced.keys().next().value
  if (match === undefined) turn.relayUnmatched++
  else turn.relayAnnounced.delete(match)
}

/** Emits the queued calls as OpenCode tool calls and ends the step, unless agy's own tools are still running. */
export function flushToolCalls(turn: Turn): void {
  if (!turn.controller) return
  const unsent = [...turn.awaitingOpenCode.values()].filter(
    (c) => !c.emittedToOpenCode && (!promptIsOver(turn) || c.userQuestion),
  )
  if (unsent.length === 0) return
  // WORKAROUND (D13): agy's ask_question call stays open until answered; close just that call in OpenCode's view.
  closeOpenBlocks(turn)
  for (const call of unsent) {
    if (call.nativeToolCallId) settleNativeToolForUserInput(turn, call.nativeToolCallId)
  }
  // agy's own tools still running hold the relayed calls back; they go out once those settle. A question whose agy
  // call could not be identified goes out anyway, so the person is asked instead of the turn waiting on itself.
  if (turn.liveTools.size > 0 && !unsent.some((c) => c.userQuestion && !c.nativeToolCallId)) return

  for (const call of unsent) emitRelayedCall(turn, call)

  const finishReason: LanguageModelV3FinishReason = {
    unified: "tool-calls",
    raw: "tool_calls",
  }
  emitPart(turn, {
    type: "finish",
    finishReason,
    usage: buildUsage(),
    providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
  })
  const ctrl = detachController(turn)
  try {
    ctrl?.close()
  } catch {}
}

function emitRelayedCall(turn: Turn, call: PendingMcpCall): void {
  call.emittedToOpenCode = true
  turn.sentCallIds.add(call.toolCallId)
  const jsonInput = JSON.stringify(call.args ?? {})
  emitPart(turn, {
    type: "tool-input-start",
    id: call.toolCallId,
    toolName: call.openCodeToolName,
    providerExecuted: false,
  })
  emitPart(turn, {
    type: "tool-input-delta",
    id: call.toolCallId,
    delta: jsonInput,
  })
  emitPart(turn, {
    type: "tool-input-end",
    id: call.toolCallId,
  })
  emitPart(turn, {
    type: "tool-call",
    toolCallId: call.toolCallId,
    toolName: call.openCodeToolName,
    input: jsonInput,
    providerExecuted: false,
    providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
  })
}

/** Answers every relayed call OpenCode has now run with its result (or a "missing" error), and forgets them. */
export function answerDispatchedCalls(
  turn: Turn,
  results: ReadonlyMap<string, { readonly text: string; readonly isError: boolean }>,
): void {
  for (const callId of [...turn.sentCallIds]) {
    turn.sentCallIds.delete(callId)
    const pending = turn.awaitingOpenCode.get(callId)
    if (!pending) continue
    turn.awaitingOpenCode.delete(callId)
    try {
      pending.abortCleanup?.()
    } catch {}
    pending.abortCleanup = undefined
    if (pending.resolved) continue
    pending.resolved = true
    const res = results.get(callId) ?? { text: `Tool result missing for ${callId}`, isError: true }
    pending.resolve({ content: [{ type: "text", text: res.text }], isError: res.isError })
  }
}
