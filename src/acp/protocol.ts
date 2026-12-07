export interface AcpDiscoveredModel {
  readonly id: string
  readonly name: string
  readonly family?: string
  readonly variants: readonly {
    readonly id: string
    readonly acpModelId: string
    readonly thoughtLevel?: string
  }[]
  readonly defaultAcpModelId: string
}

/** Per-model token limits, when a catalogue we trust reports them. */
export interface ModelLimits {
  readonly context?: number
  readonly output?: number
}

export interface AcpMcpServerHttp {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

interface AcpPermissionOption {
  readonly optionId: string
  readonly name?: string
  readonly kind?: string
}

/** The session a request is about, when it names one. */
interface AcpSessionScoped {
  readonly sessionId?: string
}

/** What a tool call is called, shown on both the permission request and the updates that report on it. */
interface AcpToolCallHead {
  readonly toolCallId?: string
  readonly title?: string
  readonly name?: string
  readonly kind?: string
  readonly rawInput?: unknown
  /** agy 1.5.25 also sends the tool's input as `args` (the same object as `rawInput`). */
  readonly args?: unknown
}

/** The tool call a permission request is about. */
interface AcpToolCallRef extends AcpToolCallHead {
  readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>
}

export interface AcpPermissionRequestParams extends AcpSessionScoped {
  readonly toolCall?: AcpToolCallRef
  readonly options?: ReadonlyArray<AcpPermissionOption>
}

export interface AcpElicitationRequestParams extends AcpSessionScoped {
  readonly mode?: string
  readonly message?: string
  readonly requestedSchema?: unknown
  readonly toolCallId?: string
  readonly [key: string]: unknown
}

interface AcpElicitationAccepted {
  readonly action: "accept"
  readonly content: Record<string, unknown>
}

interface AcpElicitationDismissed {
  readonly action: "decline" | "cancel"
}

export type AcpElicitationResponse = AcpElicitationAccepted | AcpElicitationDismissed

interface AcpPermissionSelected {
  readonly outcome: "selected"
  readonly optionId: string
}

interface AcpPermissionCancelled {
  readonly outcome: "cancelled"
}

export type AcpPermissionOutcome = AcpPermissionSelected | AcpPermissionCancelled

interface AcpTextBlock {
  readonly type: "text"
  readonly text: string
}

interface AcpImageBlock {
  readonly type: "image"
  readonly data: string
  readonly mimeType: string
}

export type AcpContentBlock = AcpTextBlock | AcpImageBlock

/** The text of a message or thought chunk; both fields are optional because the update is untrusted input. */
interface AcpTextChunk {
  readonly type?: string
  readonly text?: string
}

export interface AcpSessionUpdate extends AcpToolCallHead {
  readonly sessionUpdate: string
  readonly content?: AcpTextChunk | ReadonlyArray<unknown>
  readonly status?: string
  readonly args?: unknown
  readonly rawOutput?: unknown
  readonly locations?: unknown
  readonly used?: number
  readonly size?: number
  /**
   * Present on `config_option_update`: a full replacement snapshot of what the
   * session currently lets you configure. A dropped option id (notably
   * `thought_level` for orchestrator models) means those values are no longer
   * accepted.
   */
  readonly configOptions?: ReadonlyArray<AcpConfigOption>
  readonly [key: string]: unknown
}

/** One configurable session option (`model`, `thought_level`, `mode`) as agy reports it. */
export interface AcpConfigOption {
  readonly id?: string
  readonly currentValue?: string
  readonly options?: ReadonlyArray<{
    readonly value?: string
    readonly name?: string
    readonly description?: string
  }>
}

/** Result of `session/new` and `session/resume`. Every field is optional: agy versions differ. */
export interface AcpSessionResult {
  readonly sessionId?: string
  readonly models?: {
    readonly availableModels?: ReadonlyArray<{ readonly modelId: string; readonly name?: string }>
    readonly currentModelId?: string
  }
  readonly configOptions?: ReadonlyArray<AcpConfigOption>
  /** `_meta.antigravity.tier` carries the plan tier; read-only, display only. */
  readonly _meta?: { readonly antigravity?: { readonly tier?: unknown } }
}

/** Result of `initialize`: only the fields the plugin reads. Every field is optional and unchecked: agy versions differ. */
export interface AcpInitializeResult {
  readonly agentInfo?: { readonly version?: unknown }
  readonly agentCapabilities?: {
    readonly sessionCapabilities?: { readonly fork?: unknown; readonly additionalDirectories?: unknown }
    readonly promptCapabilities?: { readonly image?: unknown }
  }
}

/** Result of `session/set_config_option`: the session's full option snapshot after the change. */
export interface AcpConfigResult {
  readonly configOptions?: ReadonlyArray<AcpConfigOption>
}

/** The text of a message or thought chunk, when the update carries one. */
export function chunkText(update: AcpSessionUpdate): string | undefined {
  const content = update.content
  if (!content || Array.isArray(content)) return undefined
  const text = (content as { readonly text?: unknown }).text
  return typeof text === "string" ? text : undefined
}

/** Narrows an untrusted ACP result to an object, so field reads on it are safe. */
export function asRecord<T extends object>(raw: unknown): T {
  return (raw !== null && typeof raw === "object" ? raw : {}) as T
}

type TokenCounters<K extends string> = { readonly [P in K]?: number }

/** Token usage of a turn: agy sends the counters camelCase, some versions snake_case. */
type AcpUsage = TokenCounters<
  "inputTokens" | "outputTokens" | "cachedReadTokens" | "cachedWriteTokens" | "thoughtTokens" | "totalTokens"
> &
  TokenCounters<
    "input_tokens" | "output_tokens" | "cached_read_tokens" | "cached_write_tokens" | "thought_tokens" | "total_tokens"
  >

export interface AcpPromptResult {
  readonly stopReason?: string
  readonly usage?: AcpUsage
}

export type AcpAuthMethodId = "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform"
