// Maps agy's native tool calls onto the names and argument fields OpenCode's own cards read, and builds the MCP
// descriptors the relay serves. Never executes a tool, and never relays a tool agy runs itself; a name handed to
// OpenCode as a known tool only describes a call agy already made.
// Invariants: a call's mapped name stays the same through its result; card fields are additive and never overwrite
// an incoming one; unknown tools keep the acp_ prefix so OpenCode does not try to run them.
import { createHash } from "node:crypto"
import type { AcpSessionUpdate } from "../acp/protocol.js"
import type { McpToolDescriptor } from "../mcp-relay.js"
import { ACP_PROVIDER_ID } from "../prompt/history.js"
import type { BridgeSession } from "./session.js"

/** OpenCode's built-in tool that asks the user questions. */
export const OPENCODE_QUESTION_TOOL = "question"

/**
 * OpenCode's todo tool. It keeps no state of its own: OpenCode's todo list is the input of the latest completed call
 * with this name, so agy's `update_steps` shown under it fills that list (F26).
 */
const OPENCODE_TODO_TOOL = "todowrite"

/** Tools agy replaces with its own implementation, so the relay never offers OpenCode's copy. */
const AGY_OWNED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "bash",
  "shell",
  "grep",
  "glob",
  "ls",
  "list",
  // agy asks through its own ask_question, so don't offer a second way to ask.
  OPENCODE_QUESTION_TOOL,
  // agy tracks its steps with its own update_steps, shown as this tool (F26), so don't offer a second list.
  OPENCODE_TODO_TOOL,
])

/** agy's step states as OpenCode's todo states; anything unknown counts as still to do. */
const STEP_STATUS: Readonly<Record<string, string>> = {
  pending: "pending",
  in_progress: "in_progress",
  done: "completed",
  completed: "completed",
  cancelled: "cancelled",
  skipped: "cancelled",
}

/**
 * Maps an agy tool call onto the OpenCode tool name used for its stream parts.
 *
 * OpenCode Desktop renders a familiar card only for tool names it knows, so emitting `acp_bash` shows a generic
 * row instead of the usual command card. Execution stays in agy — `providerExecuted: true` — this only changes how
 * the call is displayed. The mapped name must be used unchanged for the matching tool-result part, or OpenCode
 * leaves the call without a result.
 *
 * Unknown tools keep the `acp_` prefix so they are never mistaken for a real OpenCode tool that OpenCode would try
 * to execute or permission-check.
 */
export function mapNativeToolName(name: string, kind?: string): string {
  switch (name.trim().toLowerCase()) {
    case "bash":
    case "shell":
    case "run_command":
    case "execute_command":
    case "execute":
      return "bash"
    case "read":
    case "read_file":
    case "view":
    case "view_file":
      return "read"
    case "write":
    case "write_file":
    case "write_to_file":
    case "create_file":
      return "write"
    case "edit":
    case "edit_file":
    case "str_replace":
    case "apply_patch":
    case "replace_file_content":
    case "multi_replace_file_content":
      return "edit"
    case "grep":
    case "grep_search":
    case "search_file_content":
    case "search":
      return "grep"
    case "glob":
    case "list":
    case "ls":
    case "list_dir":
    case "find_by_name":
      return "glob"
    case "webfetch":
    case "fetch":
    case "fetch_url":
    case "read_url_content":
      return "webfetch"
    case "websearch":
    case "search_web":
      return "websearch"
    case "update_steps":
      return OPENCODE_TODO_TOOL
    default:
      return CARD_BY_KIND[kind?.trim().toLowerCase() ?? ""] ?? `acp_${name}`
  }
}

/**
 * The card for a tool whose name is not known but whose ACP kind is. Display only: the call stays provider-executed.
 * `search` is left out on purpose, since it could be a code search or a web search and a wrong card would mislead.
 */
const CARD_BY_KIND: Readonly<Record<string, string>> = {
  execute: "bash",
  read: "read",
  edit: "edit",
  fetch: "webfetch",
}

interface CardContext {
  readonly agyInput: Record<string, unknown> | undefined
  readonly locationPath: string | undefined
  readonly title: unknown
  readonly add: (key: string, value: unknown) => void
}

const FILE_PATH_KEYS = ["TargetFile", "Path", "filePath", "file_path"] as const

function mapBashCard({ agyInput, title, add }: CardContext): void {
  const trimmedTitle = typeof title === "string" && title.trim() ? title.trim() : undefined
  add(
    "command",
    firstString(agyInput, "CommandLine", "cmd") ?? (agyInput?.command === undefined ? trimmedTitle : undefined),
  )
  add("description", firstString(agyInput, "toolSummary"))
  add("workdir", firstString(agyInput, "Cwd", "cwd"))
}

function mapReadCard({ agyInput, locationPath, add }: CardContext): void {
  add("path", firstString(agyInput, "Path", "AbsolutePath", "filePath", "file_path") ?? locationPath)
  const offset = firstNumber(agyInput, "StartLine", "start_line")
  const end = firstNumber(agyInput, "EndLine", "end_line")
  add("offset", offset)
  if (offset !== undefined && end !== undefined && end >= offset) add("limit", end - offset + 1)
}

function mapWriteCard({ agyInput, locationPath, add }: CardContext): void {
  add("path", firstString(agyInput, ...FILE_PATH_KEYS) ?? locationPath)
  add("content", firstString(agyInput, "CodeContent", "Content"))
}

function mapEditCard({ agyInput, locationPath, add }: CardContext): void {
  add("path", firstString(agyInput, ...FILE_PATH_KEYS) ?? locationPath)
  // replace_file_content / multi_replace_file_content (`ReplacementChunks`) and edit_file (`Edits`, seen from
  // agy 1.5.25 with Gemini) nest the text in a list; the first entry is mapped (OpenCode 2.4.5 cards show only the path, F29).
  const editChunks = pick(
    agyInput,
    ["ReplacementChunks", "Edits", "chunks"],
    Array.isArray as (value: unknown) => value is unknown[],
  )
  const firstChunk =
    editChunks?.[0] && typeof editChunks[0] === "object" ? (editChunks[0] as Record<string, unknown>) : undefined
  add(
    "oldString",
    firstString(agyInput, "TargetContent", "Target", "old_string") ??
      firstString(firstChunk, "TargetContent", "Target", "old_string"),
  )
  add(
    "newString",
    firstString(agyInput, "ReplacementContent", "Replacement", "new_string") ??
      firstString(firstChunk, "ReplacementContent", "Replacement", "new_string"),
  )
}

const CARD_FIELD_MAPPERS: Record<string, ((ctx: CardContext) => void) | undefined> = {
  bash: mapBashCard,
  read: mapReadCard,
  write: mapWriteCard,
  edit: mapEditCard,
  grep: ({ agyInput, locationPath, add }) => {
    add("pattern", firstString(agyInput, "Query", "query"))
    add("path", firstString(agyInput, "SearchPath") ?? locationPath)
  },
  glob: ({ agyInput, locationPath, add }) => {
    add("pattern", firstString(agyInput, "Pattern"))
    add("path", firstString(agyInput, "SearchDirectory", "DirectoryPath") ?? locationPath)
  },
  [OPENCODE_TODO_TOOL]: ({ agyInput, add }) => {
    const steps = pick(agyInput, ["steps"], Array.isArray as (value: unknown) => value is unknown[])
    if (!steps) return
    add(
      "todos",
      steps.flatMap((step) => {
        const record = step && typeof step === "object" ? (step as Record<string, unknown>) : undefined
        const content = firstString(record, "title", "content", "description")
        if (!content) return []
        return [{ content, status: STEP_STATUS[String(record?.status ?? "").toLowerCase()] ?? "pending" }]
      }),
    )
  },
  webfetch: ({ agyInput, add }) => add("url", firstString(agyInput, "Url")),
  websearch: ({ agyInput, add }) => add("query", firstString(agyInput, "Query")),
}

/**
 * Adds the field names OpenCode's own tool cards read next to agy's native ones (`CommandLine` -> `command`,
 * `TargetFile` -> `path`, ...). Purely additive: every original field is kept and an existing OpenCode-style field
 * is never overwritten, so a card gets what it needs and nothing is lost. Display only; agy still executes the call.
 */
export function normalizeNativeToolInput(
  displayName: string,
  rawInput: unknown,
  update?: { readonly title?: unknown; readonly locations?: unknown },
): unknown {
  const agyInput =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined
  const locations = update?.locations
  const locationPath = Array.isArray(locations)
    ? firstString(locations[0] as Record<string, unknown>, "path")
    : undefined
  const cardFields: Record<string, unknown> = {}
  const ctx: CardContext = {
    agyInput,
    locationPath,
    title: update?.title,
    add: (key, value) => {
      if (value !== undefined && (agyInput === undefined || agyInput[key] === undefined)) cardFields[key] = value
    },
  }
  CARD_FIELD_MAPPERS[displayName]?.(ctx)
  if (Object.keys(cardFields).length === 0) return rawInput
  return { ...(agyInput ?? {}), ...cardFields }
}

/**
 * A relayed `subagent` call that names an Antigravity model would start a second `agy` session from inside this
 * one: nested loops on the same account, more parallel sessions, and quota burned for nothing. Refuse it with a
 * message `agy` can act on. Only an explicit Antigravity `model` is refused; a missing `model` is left to OpenCode.
 */
export function antigravitySubagentRefusal(toolName: string, args: unknown): string | undefined {
  if (toolName !== "subagent") return undefined
  const model = args && typeof args === "object" ? (args as Record<string, unknown>).model : undefined
  if (typeof model !== "string") return undefined
  if (!model.trim().toLowerCase().startsWith(`${ACP_PROVIDER_ID}/`)) return undefined
  return (
    "Refused: a subagent cannot run on an Antigravity model, because that would start a second Antigravity " +
    "session from inside this one. Pick a model from another provider (see `opencode models`)."
  )
}

export function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: unknown }>,
  includeNativeShadowed: boolean,
): { mcpDescriptors: McpToolDescriptor[]; mcpSafeToOriginal: Map<string, string> } {
  const takenNames = new Set<string>()
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    if (!includeNativeShadowed && AGY_OWNED_TOOLS.has(toolName)) continue
    const safeName = sanitizeMcpToolName(toolName, takenNames)
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: enrichMcpToolDescription(toolName, info.description || ""),
      // OpenCode hands over JSON Schema objects; the relay normalizes them before serving.
      inputSchema: info.input as McpToolDescriptor["inputSchema"],
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal }
}

/**
 * Signature of the MCP tool set that `agy acp` actually sees for a session (`tools/list` is fetched once at
 * session/new and cached per acpSessionId). Only the tools the relay serves count: OpenCode tools that agy replaces
 * with its own (read, edit, shell...) are never relayed, so changes to them, such as switching between the build and
 * plan agents, must not start a new agy session. A new session drops agy's own context and resends history as text,
 * which costs extra usage.
 */
export function acpToolsSignatureFor(session: BridgeSession): string {
  const snapshot = session.contextSnapshot
  if (!snapshot) return "code:__missing__"
  return `code:${snapshot.relayedSignature ?? relayedToolsSignature(snapshot.mcpDescriptors)}`
}

/**
 * Order-independent fingerprint of a tool set: names, descriptions and input schemas. Hashed, because the joined
 * text of a large tool set runs to hundreds of KB and is kept per session only to be compared for equality.
 */
export function toolSetSignature(
  tools: Iterable<readonly [name: string, description: string, schema: unknown]>,
): string {
  const entries: string[] = []
  for (const [name, description, inputSchema] of tools) {
    let schema: string
    try {
      const stringified = JSON.stringify(inputSchema ?? null)
      schema = typeof stringified === "string" ? stringified : String(typeof inputSchema)
    } catch {
      schema = String(typeof inputSchema)
    }
    entries.push(`${name}\0${description}\0${schema}`)
  }
  return createHash("sha256").update(entries.sort().join("\0")).digest("base64url")
}

/** agy's shell result `{ output, exit_code }` as the text a command card expects; a non-zero exit stays visible. */
function shellOutputText(output: Record<string, unknown>): string | undefined {
  if (typeof output.output !== "string") return undefined
  const code = typeof output.exit_code === "number" ? output.exit_code : undefined
  return code !== undefined && code !== 0 ? `${output.output}\n[exit code: ${code}]` : output.output
}

/** The raw output worth showing as is, or undefined when it carries nothing (`{}` for a finished edit). */
function usableRawOutput(rawOutput: unknown): unknown {
  if (rawOutput === undefined || rawOutput === null) return undefined
  if (typeof rawOutput !== "object" || Array.isArray(rawOutput)) return rawOutput
  const output = rawOutput as Record<string, unknown>
  const shell = shellOutputText(output)
  if (shell !== undefined) return shell
  // agy reports a finished edit as `{}` plus a diff block, so an empty object falls through to the content.
  return Object.keys(output).length > 0 ? rawOutput : undefined
}

export function extractToolContentText(update: AcpSessionUpdate): unknown {
  const raw = usableRawOutput(update.rawOutput)
  if (raw !== undefined) return raw
  if (Array.isArray(update.content)) {
    const texts = (update.content as ReadonlyArray<ToolContentBlock>).map(textOfContentBlock)
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
}

type ToolContentBlock = {
  readonly type?: string
  readonly path?: unknown
  readonly oldText?: unknown
  readonly text?: unknown
  readonly content?: { readonly type?: string; readonly text?: unknown }
} | null

/** One content block as the text a tool card shows, shaped by the kind of block agy sent. */
function textOfContentBlock(block: ToolContentBlock): string {
  switch (block?.type) {
    case "diff":
      if (typeof block.path === "string") {
        return `${block.oldText === undefined || block.oldText === null ? "Created" : "Edited"} ${block.path}`
      }
      break
    case "text":
      if (typeof block.text === "string") return block.text
      break
  }
  if (block?.content?.type === "text" && typeof block.content.text === "string") return block.content.text
  return JSON.stringify(block)
}

/** `name` reduced to characters a tool name may hold, made unique against `used` with a numeric suffix. */
function sanitizeMcpToolName(name: string, takenNames: Set<string>): string {
  const base = name.replace(/[^a-zA-Z0-9_-]/g, "_") || "tool"
  if (!takenNames.has(base)) {
    takenNames.add(base)
    return base
  }
  // Count past every taken suffix rather than retrying the same candidate.
  let suffix = 2
  while (takenNames.has(`${base}_${suffix}`)) suffix++
  const unique = `${base}_${suffix}`
  takenNames.add(unique)
  return unique
}

/**
 * OpenCode's own description, which lists the configured agents and explains each parameter. The one addition is
 * the rule `antigravitySubagentRefusal` enforces, stated up front so agy does not spend a call finding it out.
 */
function enrichMcpToolDescription(toolName: string, rawDescription: string): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName !== "subagent") return base
  return `${base}\n\nA subagent cannot run on an ${ACP_PROVIDER_ID} model: leave \`model\` unset or pick another provider's.`
}

export function relayedToolsSignature(descriptors: readonly McpToolDescriptor[]): string {
  return toolSetSignature(
    descriptors.map((descriptor) => [descriptor.name, descriptor.description, descriptor.inputSchema]),
  )
}

/** Exact key first, then case- and underscore-insensitive, so `commandLine` / `command_line` still match `CommandLine`. */
function pick<T>(
  record: Record<string, unknown> | undefined,
  keys: string[],
  matches: (value: unknown) => value is T,
): T | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (matches(value)) return value
  }
  const entries = Object.entries(record)
  for (const key of keys) {
    const normalized = normalizeKey(key)
    const hit = entries.find(([entryKey, value]) => normalizeKey(entryKey) === normalized && matches(value))
    if (hit) return hit[1] as T
  }
  return undefined
}

function normalizeKey(key: string): string {
  return key.replace(/_/g, "").toLowerCase()
}

export function firstString(record: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  return pick(record, keys, isNonEmptyString)
}

function firstNumber(record: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
  return pick(record, keys, isFiniteNumber)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}
