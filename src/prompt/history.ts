// Purpose: reads and rewrites OpenCode's stored conversation for agy: sanitizing parts before a turn, building the
// thin prompt and the plain-text handoffs, and recognizing a model switch.
// Never: replays tool calls, tool results, reasoning, attachments from history, schemas, or the OpenCode system
// prompt to agy; never sends the plugin's own notices back as conversation.
// Invariants: agy owns its session history, so a normal turn carries only the latest human prompt; a handoff is
// plain text, keeps the newest lines within its budget, and includes no other model's tool traffic.
import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import type { AcpContentBlock } from "../acp/protocol.js"

export const ACP_PROVIDER_ID = "antigravity"

export const UNSAFE_INTERNAL_SIGNATURE = /\bsession_move\b|tools\.opencode\./i

/** agy writes upstream API failures into the message stream; any of these means the turn is over. */
const API_ERROR_MARKERS = [
  "API error \\(attempt \\d+\\)",
  "RESOURCE_EXHAUSTED",
  "Individual quota reached",
  "\\(code 429\\)",
  "\\(code 403\\)",
  "PERMISSION_DENIED",
]

export const API_ERROR_ABORT_PATTERN = new RegExp(API_ERROR_MARKERS.join("|"), "i")

/**
 * How agy writes an upstream failure into its reply: a line starting `API error (attempt N)` (F16). Only such a line
 * stops a turn; an answer that merely mentions `PERMISSION_DENIED` or `RESOURCE_EXHAUSTED` (explaining an error,
 * quoting a log) is the answer. A failed prompt's own error message is matched with `API_ERROR_ABORT_PATTERN`.
 */
export const API_ERROR_CHUNK_PATTERN = /(?:^|\n)\s*API error \(attempt \d+\)/i

/** Opens the plain-text history block; says what it is so agy does not read it as a fresh request. */
export const TEXT_ONLY_HANDOFF_HEADER = "Earlier conversation, as plain text (context only, not a new request):"

const CATCH_UP_HEADER =
  "Conversation since your last reply, while another model answered (plain text only; not a new request; native " +
  "tool/reasoning state is not replayed):"

export const LOCAL_COMPACTION_HEADER =
  "Antigravity keeps this conversation's full context itself, so no model was asked to summarize it. Below is a " +
  "plain-text record of the most recent exchanges, kept by OpenCode as a fallback."

/** Appended when a single over-budget history line must be cut to fit. */
const HANDOFF_TRUNCATION_MARKER = "\n... [truncated]"

/** How the plain-text history is built. */
export interface HistoryOptions {
  /** Cap for the history block, newest lines kept (default 16,000 characters). */
  readonly maxChars?: number
  /**
   * Whether a user-role message is conversation, by its text: a person's message or a background result, as
   * OpenCode stored it. OpenCode's other messages (discovered instructions, notices) are left out. Without it, every
   * one counts.
   */
  readonly isConversation?: (text: string) => boolean
}

/** Hosted tool traffic becomes text when another provider's model runs next. */
export function sanitizeForNonAcpModel(messages: unknown[]): void {
  rewriteMessageParts(
    messages,
    (part, role) => {
      const checkpoint = checkpointPartReplacement(part)
      if (checkpoint) return checkpoint
      const kind = hostedPartKind(part, role)
      return kind ? [{ type: "text", text: hostedPartText(part, kind) }] : undefined
    },
    (role) => (role === "assistant" ? "[Antigravity turn completed]" : "[Checkpoint]"),
  )
}

/**
 * Rewrites native compaction parts, effort parts, and provider media refs before OpenCode's AI SDK adapter serializes
 * history into LanguageModelV3Prompt.
 */
export function sanitizeForAcpModel(messages: unknown[]): void {
  rewriteMessageParts(
    messages,
    (part) => {
      const checkpoint = checkpointPartReplacement(part)
      if (checkpoint) return checkpoint
      const mediaSource = asObject(asObject(part.media)?.source)
      if (part.type !== "media" || mediaSource?.type !== "ref") return undefined
      return [
        {
          type: "text",
          text: `[Provider media ref ${String(mediaSource.provider ?? "")}:${String(mediaSource.id ?? "")}]`,
        },
      ]
    },
    (role) => (role === "assistant" ? "[Prior assistant step]" : undefined),
  )
}

/** The conversation without its system messages (OpenCode's system prompt never reaches agy). */
export function withoutSystem(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt {
  return prompt.filter((message) => message.role !== "system")
}

function answerIn(message: LanguageModelV3Prompt[number], callId: string) {
  if (message.role !== "tool" && message.role !== "assistant") return undefined
  for (const part of message.content) {
    if (part.type === "tool-result" && part.toolCallId === callId) return part
  }
  return undefined
}

export function extractToolResultsFromPrompt(
  prompt: LanguageModelV3Prompt,
  expectedCallIds: ReadonlySet<string>,
): Map<string, { text: string; isError: boolean }> {
  const carriers = prompt.filter((message) => message.role === "tool" || message.role === "assistant")
  const results = new Map<string, { text: string; isError: boolean }>()
  for (const callId of expectedCallIds) {
    // The latest message that answers a call wins; inside it, the first matching part.
    const answered = carriers.findLast((message) => answerIn(message, callId))
    const part = answered && answerIn(answered, callId)
    if (part) results.set(callId, formatToolResultOutput(part.output))
  }
  return results
}

/**
 * Prompt builder for a normal turn (keeps `agy` the agent). Sends ONLY the raw latest human prompt to `agy acp` with
 * zero injected OpenCode system prompt, zero `<workspace_tools_bridge>` preamble, and zero OpenCode tool/skill
 * serialization. Antigravity owns its own session history via `session/new` / `session/resume`; never replay
 * non-ACP turns.
 */
export function buildThinAcpPromptBlocks(prompt: LanguageModelV3Prompt): AcpContentBlock[] {
  const conversation = withoutSystem(prompt)
  const blocks = userMessageBlocks(conversation[latestUserIndex(conversation)])
  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }]
}

/** The blocks for an agy that does not accept images: each image becomes a line saying it was left out. */
export function withoutImages(blocks: readonly AcpContentBlock[]): AcpContentBlock[] {
  return blocks.map((block) =>
    block.type === "image"
      ? { type: "text", text: `[Attached image (${block.mimeType}) not sent: this agy does not accept images]` }
      : block,
  )
}

/**
 * The user messages OpenCode delivered after the last tool results: messages the person steered in while agy
 * worked (OpenCode delivers steers at step boundaries).
 */
export function messagesAfterToolResults(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt[number][] {
  const lastResults = prompt.findLastIndex(
    (message) =>
      message.role === "tool" ||
      (message.role === "assistant" && message.content.some((part) => part.type === "tool-result")),
  )
  if (lastResults < 0) return []
  return prompt.slice(lastResults + 1).filter((message) => message.role === "user")
}

/**
 * Background results that arrived since agy's last turn, ahead of the latest user message, in order: OpenCode's
 * `<background-result>` notices for work agy started (a subagent, a long Code Mode script). The plugin's own notes
 * in between are skipped. `isBackground` confirms each against OpenCode's stored copy; nothing else is included.
 */
export function backgroundResultsBefore(
  prompt: LanguageModelV3Prompt,
  isBackground: (text: string) => boolean,
): AcpContentBlock[] {
  const conversation = withoutSystem(prompt)
  const blocks: AcpContentBlock[] = []
  for (let index = latestUserIndex(conversation) - 1; index >= 0; index--) {
    const message = conversation[index]
    if (message.role === "assistant") {
      if (isLocalStatusMessage(message)) continue
      break
    }
    const text = messageTextOf(message)
    if (message.role === "user" && isBackground(text)) blocks.unshift({ type: "text", text })
  }
  return blocks
}

/** The ACP blocks of steered messages, as `userMessageBlocks` builds them for a prompt. */
export function steerBlocks(messages: readonly LanguageModelV3Prompt[number][]): AcpContentBlock[] {
  return messages.flatMap((message) => userMessageBlocks(message))
}

/** A message's text, trimmed: how a request message is matched to the one OpenCode stored. */
export function messageTextOf(message: LanguageModelV3Prompt[number]): string {
  return message.role === "user"
    ? message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim()
    : ""
}

/**
 * Detects a model switch that needs a handoff. Returns true only when there are UNSEEN non-ACP assistant turns since
 * the last ACP turn (the person switched to a normal model and back). Normal ACP-to-ACP flow (only ACP assistant
 * turns plus the latest user message) returns false.
 *
 * Local plugin status replies (`localStatus: true`) are skipped entirely: they are neither a completed ACP handoff
 * checkpoint nor a foreign model turn.
 */
export function hasUnseenNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  const conversation = withoutSystem(prompt)
  if (conversation.length === 0) return false
  return conversation.slice(lastAcpIndex(conversation) + 1).some(isUnseenForeignTurn)
}

/**
 * Handoff prompt builder, for an agy session that has none of the conversation: a fresh session after the
 * conversation started on another provider's model, a fork from an earlier message, a revert or move, or a failed
 * resume. Plain-text-only: ONLY `[Historical user]` / `[Historical assistant]` text turns (capped at `maxChars`,
 * newest kept), dropping all reasoning, tool calls, tool results, schemas, todos, and approvals — followed by the
 * latest raw user prompt and attachments. Zero `<workspace_tools_bridge>`, zero OpenCode system prompt, zero tool
 * schema injection.
 */
export function buildTextOnlyHandoffPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options?: HistoryOptions,
): AcpContentBlock[] {
  return historyPromptBlocks(prompt, () => 0, TEXT_ONLY_HANDOFF_HEADER, options)
}

/**
 * Catch-up prompt builder, for an agy session that kept its context while the person used another provider's model:
 * only the turns since agy's last reply, in the handoff's plain-text form, then the latest user prompt. agy already
 * has everything before, so nothing of it is sent again.
 */
export function buildCatchUpPromptBlocks(prompt: LanguageModelV3Prompt, options?: HistoryOptions): AcpContentBlock[] {
  return historyPromptBlocks(prompt, (messages) => lastAcpIndex(messages) + 1, CATCH_UP_HEADER, options)
}

/** Removes any line matching internal OpenCode signatures from arbitrary text (prompts or tool metadata). */
export function stripUnsafeInternalLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !UNSAFE_INTERNAL_SIGNATURE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/** How OpenCode words its automatic resume after a service restart. */
const OPENCODE_RESTART_TEXT = "The server restarted while you were working."

/**
 * Whether the request ends with OpenCode's automatic resume after a restart, recognized by OpenCode's own wording.
 * R10 normally knows this from the stored message type; this is its fallback for when that lookup fails.
 */
export function isRestartResume(prompt: LanguageModelV3Prompt): boolean {
  const last = withoutSystem(prompt).at(-1)
  if (last?.role !== "user") return false
  return last.content.some((part) => part.type === "text" && part.text.includes(OPENCODE_RESTART_TEXT))
}

/**
 * The compaction result for an Antigravity conversation, built locally. agy holds the real context, so asking a
 * model to summarize would spend quota on housekeeping (R6) and, if it reset agy's session, lose context. The text
 * only matters if agy's session is ever lost; it then seeds the plain-text handoff. Newest exchanges win the budget.
 */
export function localCompactionSummary(
  messages: readonly unknown[],
  maxChars = 16_000,
  isConversation?: (text: string) => boolean,
): string {
  const lines = messages.flatMap((message) => compactionLines(message, isConversation))
  const budget = Math.max(0, maxChars - LOCAL_COMPACTION_HEADER.length - 2)
  const kept: string[] = []
  let used = 0
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index] as string
    if (used + line.length + 2 > budget) {
      if (kept.length === 0) {
        kept.unshift(`${line.slice(0, Math.max(0, budget - 20))}${HANDOFF_TRUNCATION_MARKER}`)
      }
      break
    }
    kept.unshift(line)
    used += line.length + 2
  }
  return kept.length === 0 ? LOCAL_COMPACTION_HEADER : `${LOCAL_COMPACTION_HEADER}\n\n${kept.join("\n\n")}`
}

/** What a rewrite returns for one part: the parts that replace it, or `undefined` to keep it. */
type PartReplacement = unknown[] | undefined

type PartRewriter = (part: Readonly<Record<string, unknown>>, role: unknown) => PartReplacement

/**
 * Rewrites the parts of OpenCode's stored history in place (its shape is loose, so fields are read defensively).
 * A message left with no parts at all gets `emptyText(role)` as its only part, or stays empty when that returns
 * `undefined`.
 */
function rewriteMessageParts(
  messages: unknown[],
  rewrite: PartRewriter,
  emptyText: (role: unknown) => string | undefined,
): void {
  messages.forEach((message, index) => {
    const stored = asObject(message)
    if (!stored || !Array.isArray(stored.content)) return
    const rewritten = replaceParts(stored.content as readonly unknown[], (part) => rewrite(part, stored.role))
    if (rewritten === undefined) return
    const merged = mergeAdjacentTextParts(rewritten)
    const filler = merged.length > 0 ? undefined : emptyText(stored.role)
    messages[index] = { ...stored, content: filler === undefined ? merged : [{ type: "text", text: filler }] }
  })
}

/** Every part with its replacements expanded in place; `undefined` when the rewriter kept all of them. */
function replaceParts(
  parts: readonly unknown[],
  rewrite: (part: Readonly<Record<string, unknown>>) => PartReplacement,
): unknown[] | undefined {
  const expanded: unknown[] = []
  let touched = false
  for (const raw of parts) {
    const part = asObject(raw)
    const replacement = part ? rewrite(part) : undefined
    if (replacement !== undefined) touched = true
    expanded.push(...(replacement ?? [raw]))
  }
  return touched ? expanded : undefined
}

/** Compaction parts become a text summary and effort parts are dropped, whichever model runs next. */
function checkpointPartReplacement(part: Readonly<Record<string, unknown>>): unknown[] | undefined {
  if (part.type === "compaction") {
    return [
      {
        type: "text",
        text: part.text ? `[Prior conversation summary]\n${String(part.text)}` : "[Prior conversation checkpoint]",
      },
    ]
  }
  if (part.type === "effort") return []
  return undefined
}

/**
 * A hosted Antigravity tool part, and which half: provider-executed calls and results that plain Anthropic/OpenAI
 * serialisers reject because they do not know the tool name.
 */
function hostedPartKind(part: Readonly<Record<string, unknown>>, role: unknown): "call" | "result" | undefined {
  if (role !== "assistant") return undefined
  if (part.type !== "tool-call" && part.type !== "tool-result") return undefined
  if (part.providerExecuted !== true) return undefined
  const ours = Boolean(asObject(part.providerMetadata)?.[ACP_PROVIDER_ID]) || String(part.name ?? "").startsWith("acp_")
  if (!ours) return undefined
  return part.type === "tool-call" ? "call" : "result"
}

/** A hosted tool part as the plain text another model can read. */
function hostedPartText(part: Readonly<Record<string, unknown>>, kind: "call" | "result"): string {
  if (kind === "call") {
    return `[Antigravity tool call \`${String(part.name)}\`: ${compactText(part.input, 1200)}]`
  }
  return `[Antigravity tool \`${String(part.name)}\` result: ${summarizeToolResultValue(part.result)}]`
}

/** A tool result's value as short text, unwrapping `{ type: "content", value: [...] }`. */
function summarizeToolResultValue(result: unknown): string {
  const object = asObject(result)
  if (!object) return compactText(result)
  if (object.type === "content" && Array.isArray(object.value)) {
    return object.value
      .map((entry: unknown) => {
        const item = asObject(entry)
        return item?.type === "text" ? String(item.text ?? "") : `[file ${item?.mime ?? ""} ${item?.name ?? ""}]`
      })
      .join("\n")
  }
  if ("value" in object) return compactText(object.value, 6000)
  return compactText(result, 6000)
}

function mergeAdjacentTextParts(parts: readonly unknown[]): unknown[] {
  const merged: unknown[] = []
  for (const raw of parts) {
    const part = asObject(raw)
    const previous = asObject(merged[merged.length - 1])
    if (part?.type === "text" && previous?.type === "text" && !part.providerMetadata && !previous.providerMetadata) {
      merged[merged.length - 1] = {
        ...previous,
        text: `${previous.text}\n${part.text}`,
      }
    } else {
      merged.push(raw)
    }
  }
  return merged
}

function formatToolResultOutput(output: LanguageModelV3ToolResultOutput): { text: string; isError: boolean } {
  // The four value-carrying kinds differ only in wrapper and error flag.
  if (output.type === "text" || output.type === "error-text") {
    return { text: output.value, isError: output.type === "error-text" }
  }
  if (output.type === "json" || output.type === "error-json") {
    return { text: JSON.stringify(output.value), isError: output.type === "error-json" }
  }
  if (output.type === "execution-denied") {
    return {
      text: output.reason ? `Tool execution denied: ${output.reason}` : "Tool execution denied",
      isError: true,
    }
  }
  if (output.type === "content") return { text: output.value.map(contentItemText).join("\n"), isError: false }
  return { text: compactText(output), isError: false }
}

/** Whether `holder.providerOptions` or `holder.providerMetadata` has an Antigravity entry. */
function hasAcpEntry(holder: unknown): boolean {
  const object = asObject(holder)
  return ["providerOptions", "providerMetadata"].some((key) => ACP_PROVIDER_ID in (asObject(object?.[key]) ?? {}))
}

type ToolResultContentItem = Extract<LanguageModelV3ToolResultOutput, { type: "content" }>["value"][number]

function contentItemText(item: ToolResultContentItem): string {
  if (item.type === "text") return item.text
  if (item.type === "file-url" || item.type === "image-url") return `[Attachment URL: ${item.url}]`
  if (item.type === "file-data" || item.type === "image-data") {
    const named = "filename" in item && item.filename ? `: ${item.filename}` : ""
    return `[Attachment ${item.mediaType}${named}]`
  }
  return "[Attachment]"
}

function hasAcpMarker(message: LanguageModelV3Prompt[number]): boolean {
  if (message.role !== "assistant") return false
  return hasAcpEntry(message) || (message.content as readonly unknown[]).some(hasAcpEntry)
}

function fileDataToBase64(data: Uint8Array | string | URL): string | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64")
  }
  if (typeof data === "string") {
    // data: URIs carry inline base64 after the marker. The wrapper regex alone is not trusted: the captured payload
    // must itself be valid non-empty base64 (no whitespace, padded length, base64 alphabet only).
    if (data.startsWith("data:")) return dataUriBase64(data)
    // Raw inline base64 is also accepted (no URL/path/whitespace, valid alphabet, padded length). Anything else —
    // URLs, filesystem paths, plain strings, refs — falls back to an "[Attached file]" placeholder and is never sent
    // as image bytes.
    if (isInlineBase64(data)) return data
    return undefined
  }
  return undefined
}

/** Standard base64 alphabet with up to two padding characters, nothing else. */
const BASE64_ALPHABET = /^[A-Za-z0-9+/]*={0,2}$/

/** The base64 payload of a `data:` URI, when it is valid non-empty base64. */
function dataUriBase64(uri: string): string | undefined {
  const payload = /^data:[^;]+;base64,(.*)$/s.exec(uri)?.[1]
  if (!payload) return undefined
  if (/\s/.test(payload) || payload.length % 4 !== 0) return undefined
  return BASE64_ALPHABET.test(payload) ? payload : undefined
}

/**
 * Conservative inline-base64 test: standard alphabet only, padded length, a minimum size so short ids/tokens never
 * masquerade as images, and no URL, scheme, or whitespace markers anywhere in the string.
 *
 * Real base64-encoded JPEGs start with `/9j/` — a leading `/` alone must NOT reject them. Only known filesystem path
 * prefixes (`/tmp/`, `/var/`, `/home/`, `/Users/`, `/etc/`, `/usr/`, `/opt/`, `./`, `../`, `~/`) plus backslashes
 * still reject; everything else starting with `/` that matches the base64 alphabet is accepted as inline image bytes.
 */
const KNOWN_PATH_PREFIXES: readonly string[] = [
  "/tmp/",
  "/var/",
  "/home/",
  "/Users/",
  "/etc/",
  "/usr/",
  "/opt/",
  "./",
  "../",
  "~/",
]

const hasBase64Shape = (data: string): boolean => data.length >= 32 && data.length % 4 === 0 && !/\s/.test(data)

const hasNoUrlMarker = (data: string): boolean => !data.includes("://") && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)

const looksLikeFilesystemPath = (data: string): boolean =>
  data.includes("\\") || KNOWN_PATH_PREFIXES.some((prefix) => data.startsWith(prefix)) || looksLikeUnixPath(data)

const isInlineBase64 = (data: string): boolean =>
  hasBase64Shape(data) && hasNoUrlMarker(data) && !looksLikeFilesystemPath(data) && BASE64_ALPHABET.test(data)

// Unix-path-shaped strings like `/workspace/assets/screenshots/abcdef` use only path-safe chars and slashes but are
// not image bytes. A leading `/` with 2+ path-like segments (`[A-Za-z0-9_.-]+`) and no base64-only markers
// (`=` padding or `+`) is rejected — except real JPEG base64, which starts with `/9j/` and must keep working.
function looksLikeUnixPath(data: string): boolean {
  if (!data.startsWith("/") || data.startsWith("/9j/") || !data.slice(1).includes("/")) return false
  const segments = data.split("/").filter(Boolean)
  return segments.length >= 2 && segments.every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment)) && !/[+=]/.test(data)
}

/** Index of the latest user message, the only turn trigger, or -1. */
function latestUserIndex(messages: LanguageModelV3Prompt): number {
  let index = messages.length - 1
  while (index >= 0 && messages[index].role !== "user") index--
  return index
}

/** The ACP blocks of one user message: its text, images as image blocks, other files as a placeholder line. */
function userMessageBlocks(message: LanguageModelV3Prompt[number] | undefined): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  if (message?.role !== "user") return blocks
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text.length > 0) blocks.push({ type: "text", text: part.text })
    } else if (part.type === "file") {
      const base64 = fileDataToBase64(part.data)
      blocks.push(
        part.mediaType.startsWith("image/") && base64
          ? { type: "image", data: base64, mimeType: part.mediaType }
          : { type: "text", text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]` },
      )
    }
  }
  return blocks
}

/**
 * The plugin's own replies (paused account, skipped restart, agy missing or signed out, unknown model, refused
 * request) are emitted by `createImmediateTextStream` with a `{ [ACP_PROVIDER_ID]: { localStatus: true } }` marker.
 * They are neither ACP turns nor foreign model turns and must be skipped when scanning history.
 */
function isLocalStatusMessage(message: unknown): boolean {
  const object = asObject(message)
  const parts = Array.isArray(object?.content) ? (object.content as readonly unknown[]) : []
  const local =
    isLocalStatus(message) ||
    isLocalStatus(object?.providerOptions) ||
    isLocalStatus(object?.providerMetadata) ||
    parts.some(isLocalStatus)
  // An agy reply the plugin appended a notice to (an action agy took without asking) is still agy's reply.
  return local && !parts.some(isAgyOutput)
}

/** The plugin's Antigravity entry on a message or part (`providerMetadata` or `providerOptions`). */
function acpEntry(holder: unknown): Readonly<Record<string, unknown>> | undefined {
  const object = asObject(holder)
  return asObject(
    asObject(object?.providerMetadata)?.[ACP_PROVIDER_ID] ?? asObject(object?.providerOptions)?.[ACP_PROVIDER_ID],
  )
}

/** A part (or message) the plugin wrote itself: a notice, not conversation. */
function isLocalStatus(holder: unknown): boolean {
  return acpEntry(holder)?.localStatus === true
}

/** A part agy produced. */
function isAgyOutput(holder: unknown): boolean {
  return acpEntry(holder)?.acp === true
}

/** A finished reply from another model that agy has not seen yet: the reason a handoff is needed. */
function isUnseenForeignTurn(message: LanguageModelV3Prompt[number]): boolean {
  if (isLocalStatusMessage(message) || message.role !== "assistant") return false
  return Array.isArray(message.content) && message.content.length > 0 && !hasAcpMarker(message)
}

/** Index of the latest Antigravity assistant turn, skipping local status replies, or -1. */
function lastAcpIndex(messages: LanguageModelV3Prompt): number {
  return messages.findLastIndex((message) => !isLocalStatusMessage(message) && hasAcpMarker(message))
}

function extractHistoryText(message: LanguageModelV3Prompt[number]): string {
  const chunks: string[] = []
  for (const part of message.content) {
    if (!part || typeof part !== "object" || isLocalStatus(part)) continue
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      chunks.push(part.text.trim())
    }
    // Deliberately dropped: file, image, tool-call, tool-result, reasoning, and any other non-text parts (no
    // tool/reasoning replay, no attachments).
  }
  return chunks.join("\n").trim()
}

/** One `[Historical user]` / `[Historical assistant]` line, or none for other roles, empty text and local notices. */
function historyLine(message: LanguageModelV3Prompt[number], isConversation?: (text: string) => boolean): string[] {
  if (message.role !== "user" && message.role !== "assistant") return []
  // The plugin's own notices are harness output, not conversation history — never send them upstream.
  if (isLocalStatusMessage(message)) return []
  // OpenCode hands its own messages (discovered instructions, notices) to the model as user messages: not conversation.
  if (message.role === "user" && isConversation && !isConversation(messageTextOf(message))) return []
  const text = extractHistoryText(message)
  if (!text) return []
  return [message.role === "user" ? `[Historical user]: ${text}` : `[Historical assistant]: ${text}`]
}

/**
 * Drops the oldest lines (in place) until the rest fit `budget`, counting 2 separator characters per line. A single
 * line that still does not fit is cut and marked, or dropped when not even the marker fits.
 */
function keepNewestLines(lines: string[], budget: number): void {
  let total = lines.reduce((sum, line) => sum + line.length + 2, 0)
  while (lines.length > 1 && total > budget) {
    total -= (lines.shift() ?? "").length + 2
  }
  if (lines.length !== 1 || lines[0].length + 2 <= budget) return
  if (budget <= HANDOFF_TRUNCATION_MARKER.length + 2) {
    lines.length = 0
  } else {
    lines[0] = `${lines[0].slice(0, budget - HANDOFF_TRUNCATION_MARKER.length - 2)}${HANDOFF_TRUNCATION_MARKER}`
  }
}

function historyPromptBlocks(
  prompt: LanguageModelV3Prompt,
  from: (messages: LanguageModelV3Prompt) => number,
  header: string,
  options: HistoryOptions | undefined,
): AcpContentBlock[] {
  const conversation = withoutSystem(prompt)
  if (conversation.length === 0) {
    return [{ type: "text", text: "Continue." }]
  }
  const currentUserIndex = latestUserIndex(conversation)
  const currentUser = currentUserIndex >= 0 ? conversation[currentUserIndex] : undefined
  const priorMessages = currentUserIndex > 0 ? conversation.slice(from(conversation), currentUserIndex) : []
  const lines = priorMessages.flatMap((message) => historyLine(message, options?.isConversation))

  // Newest-first budget: drop oldest lines first so the most recent context survives. The header line is framing
  // overhead reserved up front (the "\n\n" separators and trailing newline are counted by the +2 per line), so the
  // entire historical block (excluding the latest user prompt) never exceeds maxChars.
  keepNewestLines(lines, Math.max(0, (options?.maxChars ?? 16_000) - header.length))

  const blocks: AcpContentBlock[] = []
  if (lines.length > 0) {
    blocks.push({ type: "text", text: `${header}\n${lines.join("\n\n")}\n` })
  }
  blocks.push(...userMessageBlocks(currentUser))
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}

function compactionLines(raw: unknown, isConversation?: (text: string) => boolean): string[] {
  const message = asObject(raw)
  if (message?.role !== "user" && message?.role !== "assistant") return []
  // Local plugin notices (blocked, signed out...) are not conversation.
  if (isLocalStatusMessage(message)) return []
  const text = messageContentText(message.content)
  // OpenCode's own user-role messages (discovered instructions, notices) are not conversation either: the summary may
  // later reach agy in a handoff, so it holds only what a person wrote and agy answered (R5).
  if (message.role === "user" && isConversation && !isConversation(text)) return []
  return text ? [`${message.role === "user" ? "User" : "Assistant"}: ${text}`] : []
}

function messageContentText(content: unknown): string {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      const typed = part as { readonly type?: unknown; readonly text?: unknown } | null
      return typed?.type === "text" && typeof typed.text === "string" && !isLocalStatus(typed) ? typed.text.trim() : ""
    })
    .filter(Boolean)
    .join("\n")
    .trim()
}

/** `text`, cut at `maxLength` with a note of how much was dropped. */
function cutText(text: string, maxLength = 6000): string {
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength)}\n... [truncated ${text.length - maxLength} chars]`
}

/** Anything as short text: strings as they are, everything else as JSON when it serialises. */
function compactText(value: unknown, maxLength = 2000): string {
  if (typeof value === "string") return cutText(value, maxLength)
  try {
    return cutText(JSON.stringify(value), maxLength)
  } catch {
    // Circular, BigInt and the like: the default string form still says something.
    return cutText(String(value), maxLength)
  }
}

/** Narrows a value from OpenCode's history (any shape) to an object whose fields can be read, or `undefined`. */
function asObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}
