// Purpose: turns the ACP activity of one OpenCode turn into AI SDK stream parts, and owns the turn's prompt state.
// Never: talks to agy, touches storage, or owns process state; it only appends parts to a turn's stream.
// Invariants: a part goes to the attached controller or is buffered in order; every relayed tool call still waiting
// is answered exactly once when the turn ends; the prompt moves only along `nextPromptState`.
import type {
  JSONValue,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { AcpPromptResult } from "../acp/protocol.js"
import type { McpCallToolResult } from "../mcp-relay.js"
import { ACP_PROVIDER_ID } from "../prompt/history.js"

export interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (result: McpCallToolResult) => void
  abortCleanup?: () => void
  /** A question agy asked, carried through OpenCode's `question` tool. */
  readonly userQuestion?: boolean
  /** agy's own open ask_question call, closed in OpenCode's view once the question is shown. */
  readonly nativeToolCallId?: string
}

export interface Turn {
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  detachSink?: () => void
  readonly queued: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  seq: number
  readonly liveTools: Map<string, string>
  readonly relayOwnedIds: Set<string>
  /** Name, title and input of agy's open tool calls, to find its ask_question call; dropped once a call finishes. */
  toolTexts?: Map<string, string>
  /** agy's file-changing or command tool calls this turn, and which of them agy asked permission for. */
  readonly guards: Map<string, { asked: boolean }>
  /** Set when this turn should end with the one-time "agy did not ask" notice. */
  needsNotice?: boolean
  readonly awaitingOpenCode: Map<string, PendingMcpCall>
  readonly sentCallIds: Set<string>
  /**
   * agy's calls to OpenCode's tools (`mcp_oc_*`) it has announced but that have not reached the relay yet. Relayed calls
   * go out to OpenCode once none is outstanding, so calls agy makes together share one step without a timer.
   */
  readonly relayAnnounced: Map<string, string>
  /** Calls that reached the relay before agy's announcement of them was read; each such announcement is consumed. */
  relayUnmatched: number
  /** The OpenCode message holding each of agy's live tool calls, as OpenCode reports it (`session.tool.input.started`). */
  readonly toolRows: Map<string, string>
  /**
   * Set when the turn ended with an error while OpenCode was running tools for it (the step's stream detached): the
   * error waits for OpenCode's next request, which carries those tools' results (`heldCallIds`), and answers it.
   */
  endedWith?: Error
  heldCallIds?: ReadonlySet<string>
  /** Permission requests waiting for their call's row; answered undefined when the step's stream detaches. */
  readonly toolRowWaiters: Map<string, Array<(messageID: string | undefined) => void>>
  /** Where agy's `session/prompt` for this turn stands; changed only through `advancePrompt`. */
  state: PromptState
  /**
   * Counts the prompts sent in this turn. A steer sends another one; agy then answers the earlier prompt early
   * with `end_turn` while the turn goes on (docs/FACTS.md F19), so only the latest prompt's answer counts.
   */
  promptCount: number
  /** A steered message is being checked and sent: the turn does not finish meanwhile. */
  steering?: boolean
}

/**
 * The lifecycle of agy's `session/prompt` for one turn:
 *
 *     waiting --dispatch--> running --result---> settled
 *                              |------error----> failed
 *                              `--refused------> stopped   (quota or access denied: never retried)
 *     running, settled --steer--> running   (a message the person steered in: the next prompt of the same turn)
 *
 * `waiting` covers setup before the prompt goes out (a cancel there sends nothing). `settled`, `failed` and
 * `stopped` are final. Events outside the table are ignored, which is how a late result after an upstream stop, or
 * a second result, stays harmless.
 */
export type PromptState =
  | { readonly phase: "waiting" }
  | { readonly phase: "running" }
  | { readonly phase: "settled"; readonly result: AcpPromptResult }
  | { readonly phase: "failed"; readonly error: Error }
  | { readonly phase: "stopped" }

export type PromptEvent =
  | { readonly type: "dispatch" }
  | { readonly type: "result"; readonly result: AcpPromptResult }
  | { readonly type: "error"; readonly error: Error }
  | { readonly type: "refused" }
  | { readonly type: "steer" }

/** Applies an event to the turn. Returns false when it does not apply, so the caller can drop it. */
export function advancePrompt(turn: Turn, event: PromptEvent): boolean {
  const next = nextPromptState(turn.state, event)
  if (!next) return false
  turn.state = next
  return true
}

/** The next state, or undefined when the event does not apply (the caller then ignores it). */
export function nextPromptState(state: PromptState, event: PromptEvent): PromptState | undefined {
  switch (state.phase) {
    case "waiting":
      return event.type === "dispatch" ? { phase: "running" } : undefined
    case "running":
      if (event.type === "result") return { phase: "settled", result: event.result }
      if (event.type === "error") return { phase: "failed", error: event.error }
      if (event.type === "refused") return { phase: "stopped" }
      if (event.type === "steer") return { phase: "running" }
      return undefined
    case "settled":
      return event.type === "steer" ? { phase: "running" } : undefined
    default:
      return undefined
  }
}

/** Whether agy's prompt has finished one way or another (no more output or relayed calls belong to it). */
export function promptIsOver(turn: Turn): boolean {
  return turn.state.phase === "settled" || turn.state.phase === "failed" || turn.state.phase === "stopped"
}

/** The prompt result, once settled (usage and stop reason come from it). */
export function promptResult(turn: Turn): AcpPromptResult | undefined {
  return turn.state.phase === "settled" ? turn.state.result : undefined
}

const USAGE_KEYS = {
  input: ["inputTokens", "input_tokens"],
  output: ["outputTokens", "output_tokens"],
  total: ["totalTokens", "total_tokens"],
  cacheRead: ["cachedReadTokens", "cached_read_tokens"],
  cacheWrite: ["cachedWriteTokens", "cached_write_tokens"],
  thought: ["thoughtTokens", "thought_tokens"],
} as const

/**
 * The turn's usage as OpenCode expects it. agy may omit the input count but report a total, and may report the
 * context size separately; the input total is the first of those that exists. Cache counts are capped so they never
 * exceed the input they belong to, and uncached input stays non-negative.
 */
export function buildUsage(raw?: AcpPromptResult["usage"], activeContextUsed?: number): LanguageModelV3Usage {
  const reportedUsage = (raw ?? {}) as Record<string, unknown>
  const outputTotal = firstReportedNumber(reportedUsage, USAGE_KEYS.output)
  const reportedInput = firstReportedNumber(reportedUsage, USAGE_KEYS.input)
  const reportedTotal = firstReportedNumber(reportedUsage, USAGE_KEYS.total)
  const reportedCacheRead = firstReportedNumber(reportedUsage, USAGE_KEYS.cacheRead)
  const reportedCacheWrite = firstReportedNumber(reportedUsage, USAGE_KEYS.cacheWrite)
  const reportedThought = firstReportedNumber(reportedUsage, USAGE_KEYS.thought)

  // A total below the output count is inconsistent: it says nothing about the input.
  const inputFromTotal =
    reportedTotal !== undefined && outputTotal !== undefined && reportedTotal >= outputTotal
      ? reportedTotal - outputTotal
      : undefined
  const inputFromContext =
    activeContextUsed !== undefined && Number.isFinite(activeContextUsed) && activeContextUsed > 0
      ? activeContextUsed
      : undefined
  const inputTotal = reportedInput ?? inputFromTotal ?? inputFromContext

  const cacheRead = cappedAt(reportedCacheRead, inputTotal)
  const cacheWrite = cappedAt(reportedCacheWrite, inputTotal === undefined ? undefined : inputTotal - (cacheRead ?? 0))
  const uncached = inputTotal === undefined ? undefined : Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
  const textTotal = outputTotal === undefined ? undefined : Math.max(0, outputTotal - (reportedThought ?? 0))

  return {
    inputTokens: { total: inputTotal, noCache: uncached, cacheRead, cacheWrite },
    outputTokens: { total: outputTotal, text: textTotal, reasoning: reportedThought },
  }
}

export function detachController(turn: Turn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
  const controller = turn.controller
  // A call not given a row by now gets none in this step: nothing waits for it any longer.
  for (const waiters of turn.toolRowWaiters.values()) for (const answer of waiters) answer(undefined)
  turn.toolRowWaiters.clear()
  turn.detachSink?.()
  turn.controller = undefined
  turn.detachSink = undefined
  return controller
}

/** Hands a part to OpenCode when it is reading this step, otherwise keeps it for when it does. */
export function emitPart(turn: Turn, part: LanguageModelV3StreamPart): void {
  const controller = turn.controller
  if (!controller) {
    turn.queued.push(part)
    return
  }
  try {
    controller.enqueue(part)
  } catch {
    // The reader went away mid-step: keep the part, the turn is closing anyway.
    turn.queued.push(part)
  }
}

export function closeOpenBlocks(turn: Turn): void {
  endOpenBlock(turn, "openReasoningId")
  endOpenBlock(turn, "openTextId")
}

/** Ends the reasoning or text block still open in `field`, if there is one. */
function endOpenBlock(turn: Turn, field: "openReasoningId" | "openTextId"): void {
  const id = turn[field]
  if (id === undefined) return
  turn[field] = undefined
  const part: LanguageModelV3StreamPart =
    field === "openReasoningId"
      ? { type: "reasoning-end", id, ...ACP_PROVENANCE }
      : { type: "text-end", id, ...ACP_PROVENANCE }
  emitPart(turn, part)
}

const ACP_PROVENANCE = { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }

const LOCAL_PROVENANCE = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const

/** Appends thinking text: closes an open text block first, opens a reasoning block when none is open. */
export function appendReasoning(turn: Turn, text: string): void {
  if (turn.openTextId) {
    const id = turn.openTextId
    turn.openTextId = undefined
    emitPart(turn, { type: "text-end", id, ...ACP_PROVENANCE })
  }
  if (!turn.openReasoningId) {
    turn.openReasoningId = `r_${++turn.seq}`
    emitPart(turn, { type: "reasoning-start", id: turn.openReasoningId, ...ACP_PROVENANCE })
  }
  emitPart(turn, { type: "reasoning-delta", id: turn.openReasoningId, delta: text })
}

/** Appends answer text: closes an open reasoning block first, opens a text block when none is open. */
export function appendText(turn: Turn, text: string): void {
  if (turn.openReasoningId) {
    const id = turn.openReasoningId
    turn.openReasoningId = undefined
    emitPart(turn, { type: "reasoning-end", id, ...ACP_PROVENANCE })
  }
  if (!turn.openTextId) {
    turn.openTextId = `t_${++turn.seq}`
    emitPart(turn, { type: "text-start", id: turn.openTextId, ...ACP_PROVENANCE })
  }
  emitPart(turn, { type: "text-delta", id: turn.openTextId, delta: text })
}

/**
 * One complete text block. `local` marks text the plugin wrote itself (notices, status), which never goes back to
 * agy as history; otherwise it is agy's.
 */
export function emitTextBlock(turn: Turn, text: string, local: boolean): void {
  const id = `t_${++turn.seq}`
  const provenance = {
    providerMetadata: { [ACP_PROVIDER_ID]: local ? { localStatus: true } : { acp: true } },
  }
  emitPart(turn, { type: "text-start", id, ...provenance })
  emitPart(turn, { type: "text-delta", id, delta: text })
  emitPart(turn, { type: "text-end", id, ...provenance })
}

/** A native agy tool call (its own read, edit, shell...) as a provider-executed OpenCode tool call. */
export function emitNativeToolCall(turn: Turn, callId: string, toolName: string, jsonInput: string): void {
  emitPart(turn, { type: "tool-input-start", id: callId, toolName, providerExecuted: true })
  emitPart(turn, { type: "tool-input-delta", id: callId, delta: jsonInput })
  emitPart(turn, { type: "tool-input-end", id: callId })
  emitPart(turn, {
    type: "tool-call",
    toolCallId: callId,
    toolName,
    input: jsonInput,
    providerExecuted: true,
    ...ACP_PROVENANCE,
  })
}

/** The result of a native agy tool call. `toolName` must be the name emitted on the call, or OpenCode drops it. */
export function emitNativeToolResult(
  turn: Turn,
  callId: string,
  toolName: string,
  result: NonNullable<JSONValue>,
  isError: boolean,
): void {
  emitPart(turn, { type: "tool-result", toolCallId: callId, toolName, result, isError, ...ACP_PROVENANCE })
}

export function finishControllerWithError(turn: Turn, error: Error): void {
  const controller = detachController(turn)
  if (!controller) {
    turn.queued.push({ type: "error", error })
    return
  }
  try {
    controller.enqueue({ type: "error", error })
    controller.close()
  } catch {}
}

/**
 * Closes agy's open ask_question call in OpenCode's view, so the `question` tool call can follow it. agy's later
 * updates for that call are ignored; agy gets the answer through the elicitation response.
 */
export function settleNativeToolForUserInput(turn: Turn, toolCallId: string): void {
  const toolName = turn.liveTools.get(toolCallId)
  if (toolName === undefined) return
  turn.liveTools.delete(toolCallId)
  turn.toolTexts?.delete(toolCallId)
  turn.relayOwnedIds.add(toolCallId)
  emitPart(turn, {
    type: "tool-result",
    toolCallId,
    toolName,
    result: { status: "asked", message: "Asked the user with OpenCode's question tool." },
    isError: false,
    providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
  })
}

/**
 * Closes agy's tool calls that never reported a final status, so none stays running in OpenCode's view: `unknown`
 * when the turn ended normally, `cancelled` when it was stopped (ACP: the client should mark them cancelled on
 * cancel).
 */
export function finishUnconfirmedNativeTools(turn: Turn, outcome: "unknown" | "cancelled" = "unknown"): void {
  for (const [toolCallId, toolName] of turn.liveTools) {
    emitPart(turn, {
      type: "tool-result",
      toolCallId,
      toolName,
      result:
        outcome === "cancelled"
          ? { status: "cancelled", message: "The turn was stopped before this tool call finished." }
          : { status: "unknown", message: "ACP did not report a final status for this tool call." },
      isError: true,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }
  turn.liveTools.clear()
  turn.toolTexts?.clear()
  turn.toolRows.clear()
}

export function createImmediateTextStream(text: string, rawFinish: string): ReadableStream<LanguageModelV3StreamPart> {
  // The plugin's own replies (paused account, skipped restart, agy missing or signed out, unknown model, refused
  // request, plugin reload) rather than a turn that went through `agy acp`. Marked `localStatus` so
  // hasUnseenNonAcpAssistantHistory skips them: they are neither a completed ACP checkpoint nor a foreign model turn.
  const id = "t_1"
  const parts: LanguageModelV3StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id, ...LOCAL_PROVENANCE },
    { type: "text-delta", id, delta: text },
    { type: "text-end", id, ...LOCAL_PROVENANCE },
    { type: "finish", finishReason: { unified: "stop", raw: rawFinish }, usage: buildUsage(), ...LOCAL_PROVENANCE },
  ]
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

/**
 * Settles everything agy streamed so far before a turn is finished: answers relayed calls
 * still waiting for OpenCode with `reason`, closes open blocks, and ends native tools agy never confirmed.
 */
export function settleTurnOutput(turn: Turn, reason: string): void {
  failPendingCalls(turn, reason)
  closeOpenBlocks(turn)
  finishUnconfirmedNativeTools(turn)
}

/** Detaches the turn's stream and closes it; a stream OpenCode already closed is ignored. */
export function closeTurnStream(turn: Turn): void {
  const controller = detachController(turn)
  try {
    controller?.close()
  } catch {}
}

/**
 * Answers every relayed OpenCode tool call that is still waiting with an error carrying `text`, releases their abort
 * listeners, and forgets them. Used whenever a turn ends before OpenCode returned their results.
 */
export function failPendingCalls(turn: Turn, text: string): void {
  for (const call of turn.awaitingOpenCode.values()) {
    try {
      call.abortCleanup?.()
    } catch {}
    call.abortCleanup = undefined
    if (call.resolved) continue
    call.resolved = true
    call.resolve({
      content: [{ type: "text", text }],
      isError: true,
    })
  }
  turn.awaitingOpenCode.clear()
  turn.sentCallIds.clear()
}

/**
 * Ends the turn with `error`: what agy streamed is settled, calls still waiting are answered with `reason`, and the
 * error goes to OpenCode. When OpenCode is running tools for the turn (no stream attached, calls out), the error is
 * kept for OpenCode's next request, the one carrying those results, so it is shown there instead of that request
 * being taken for a new prompt. Returns true then: the caller must keep the turn as the session's active turn.
 */
export function endTurnWithError(turn: Turn, error: Error, reason: string): boolean {
  const held = !turn.controller && turn.sentCallIds.size > 0
  if (held) turn.heldCallIds = new Set(turn.sentCallIds)
  settleTurnOutput(turn, reason)
  finishControllerWithError(turn, error)
  if (held) turn.endedWith = error
  return held
}

/** A turn with nothing sent and nothing emitted yet. */
export function newTurn(): Turn {
  return {
    queued: [],
    seq: 0,
    liveTools: new Map(),
    relayOwnedIds: new Set(),
    guards: new Map(),
    awaitingOpenCode: new Map(),
    sentCallIds: new Set(),
    relayAnnounced: new Map(),
    relayUnmatched: 0,
    toolRows: new Map(),
    toolRowWaiters: new Map(),
    state: { phase: "waiting" },
    promptCount: 0,
  }
}

/** `doGenerate`: the whole streamed turn as one result. */
export async function collectStream(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const texts: string[] = []
  const reasonings: string[] = []
  let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }
  let usage: LanguageModelV3Usage = buildUsage()

  for await (const part of stream) {
    if (part.type === "text-delta") texts.push(part.delta)
    else if (part.type === "reasoning-delta") reasonings.push(part.delta)
    else if (part.type === "error") throw part.error
    else if (part.type === "finish") {
      finishReason = part.finishReason
      usage = part.usage
    }
  }

  const content: LanguageModelV3Content[] = []
  if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") })
  if (texts.length > 0) content.push({ type: "text", text: texts.join("") })
  return { content, finishReason, usage, warnings: [] }
}

/** agy reports usage in camelCase or snake_case depending on version: take the first usable one. */
function firstReportedNumber(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

/** Never above `limit`, never below zero; `undefined` stays `undefined`. */
function cappedAt(value: number | undefined, limit: number | undefined): number | undefined {
  if (value === undefined) return undefined
  if (limit === undefined) return value
  return Math.min(value, Math.max(0, limit))
}
