// agy's native tools (its own read, edit, shell...) shown in OpenCode as provider-executed tool parts.
// Never: runs, approves or refuses a tool; agy runs its own tools, and permission requests go through
// agy-requests.ts. This only mirrors what agy reports into the turn's stream.
// Invariants: a call's result uses the name emitted on its call; agy's updates about relayed `mcp_oc_*` calls are
// skipped (those calls have their own parts); a file-changing or command call that completes without agy having asked
// is reported once through `onUnasked`.
import type { JSONValue } from "@ai-sdk/provider"
import type { AcpSessionUpdate } from "../acp/protocol.js"
import { flushToolCalls, noteRelayAnnounced, noteRelayAnnouncementEnded } from "./relay-calls.js"
import { closeOpenBlocks, emitNativeToolCall, emitNativeToolResult, type Turn } from "./stream.js"
import { extractToolContentText, mapNativeToolName, normalizeNativeToolInput } from "./tools.js"

/** The statuses that end a tool call. */
const FINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "error", "cancelled"])

/** Tool kinds that change files or run commands: OpenCode must have been asked before they ran. */
const GUARDED_KINDS = new Set(["edit", "delete", "move", "execute"])

/**
 * One `tool_call` / `tool_call_update` from agy. `onUnasked` runs when a guarded call completed without agy asking
 * OpenCode first (agy's own Tool Permission approved it).
 */
export function onNativeToolUpdate(turn: Turn, update: AcpSessionUpdate, onUnasked: () => void): void {
  const callId = String(update.toolCallId ?? "")
  if (!callId) return
  if (turn.relayOwnedIds.has(callId)) {
    // A relayed call agy announced but that ended without reaching the relay no longer holds the others back.
    if (FINAL_STATUSES.has(String(update.status ?? ""))) noteRelayAnnouncementEnded(turn, callId)
    return
  }

  // OpenCode requires the result to use the name emitted on the call.
  const displayName = turn.liveTools.get(callId) ?? startNativeTool(turn, callId, update)
  if (displayName === undefined) return

  const status = String(update.status ?? "")
  if (FINAL_STATUSES.has(status)) {
    finishNativeTool(turn, callId, displayName, status, update, onUnasked)
  }
}

/**
 * Emits the OpenCode tool call for agy's first update about a native tool, and returns its OpenCode name. Returns
 * `undefined` for updates that start nothing: relayed MCP calls (they have their own parts) and updates for a call
 * that was never announced.
 */
function startNativeTool(turn: Turn, callId: string, update: AcpSessionUpdate): string | undefined {
  const name = String(update.name ?? update.kind ?? "tool")
  if (name.startsWith("mcp_oc_")) {
    turn.relayOwnedIds.add(callId)
    // A call already over at its first update (refused, unknown tool) will never reach the relay: not waited for.
    if (!FINAL_STATUSES.has(String(update.status ?? ""))) noteRelayAnnounced(turn, callId, name)
    return undefined
  }
  if (update.sessionUpdate !== "tool_call") return undefined

  closeOpenBlocks(turn)
  if (GUARDED_KINDS.has(String(update.kind ?? "")) && !turn.guards.has(callId)) {
    turn.guards.set(callId, { asked: false })
  }
  const displayName = mapNativeToolName(name, typeof update.kind === "string" ? update.kind : undefined)
  turn.liveTools.set(callId, displayName)
  const rawInput = normalizeNativeToolInput(displayName, update.rawInput ?? update.args ?? {}, update)
  const jsonInput = JSON.stringify(rawInput)
  turn.toolTexts ??= new Map()
  // The name first, then the title and every text in the input as written (not JSON-escaped), so a question with
  // quotes or line breaks is found as agy asked it.
  turn.toolTexts.set(callId, [name, String(update.title ?? ""), ...textsIn(rawInput)].join("\n"))
  emitNativeToolCall(turn, callId, displayName, jsonInput)
  return displayName
}

/** Every string in a tool input, at any depth. */
function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(textsIn)
  if (value && typeof value === "object") return Object.values(value).flatMap(textsIn)
  return []
}

/** Emits the result of a native tool that reached a final status. */
function finishNativeTool(
  turn: Turn,
  callId: string,
  displayName: string,
  status: string,
  update: AcpSessionUpdate,
  onUnasked: () => void,
): void {
  turn.liveTools.delete(callId)
  // Only open calls are searched for agy's ask_question (relay-calls.ts); a finished one's input (whole file contents
  // for a write) need not stay in memory for the rest of the turn.
  turn.toolTexts?.delete(callId)
  turn.toolRows.delete(callId)
  if (status === "completed" && turn.guards.get(callId)?.asked === false) onUnasked()
  const resultPayload = extractToolContentText(update)
  emitNativeToolResult(
    turn,
    callId,
    displayName,
    (resultPayload ?? { status }) as NonNullable<JSONValue>,
    status !== "completed",
  )

  // Relayed OpenCode tool calls waiting for this native tool to settle can go out now.
  if (turn.awaitingOpenCode.size > 0) {
    flushToolCalls(turn)
  }
}
