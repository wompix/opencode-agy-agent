// Conversation builders in OpenCode's stored shape, with the Antigravity markers applied by the variant.
const ACP = "antigravity"
const ACP_TURN = { [ACP]: { acp: true } }
const LOCAL_NOTICE = { [ACP]: { localStatus: true } }

export function userText(text: string) {
  return { role: "user", content: [{ type: "text", text }] }
}

export function userWithAttachments(parts: readonly unknown[]) {
  return { role: "user", content: [...parts] }
}

export interface AgyTurnOptions {
  readonly text?: string
  readonly reasoning?: string
  /** Extra content parts, such as tool calls, results or a local notice. */
  readonly tools?: readonly unknown[]
  /** The Antigravity entry; omit for an ACP turn, `null` for a plain foreign reply, or a named marker. */
  readonly metadata?: Record<string, unknown> | null
}

/** An assistant turn agy produced; defaults to an ACP turn. */
export function agyTurn(options: AgyTurnOptions = {}) {
  const content: unknown[] = []
  if (options.text !== undefined) content.push({ type: "text", text: options.text })
  if (options.reasoning !== undefined) content.push({ type: "reasoning", text: options.reasoning })
  if (options.tools) content.push(...options.tools)
  const message: any = { role: "assistant", content }
  if (options.metadata !== null) {
    message.providerOptions = { [ACP]: options.metadata ?? ACP_TURN[ACP] }
  }
  return message
}

/** A finished reply from another provider's model, which agy has not seen. */
export function foreignTurn(text: string) {
  return agyTurn({ text, metadata: null })
}

/** A compaction result in OpenCode's stored conversation. */
export function compacted(summary = "Summary") {
  return { role: "assistant", content: [{ type: "compaction", text: summary }] }
}

/** A relayed tool result in OpenCode's stored shape. */
export function toolResult(callId: string, output: string, toolName?: string, kind = "text") {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: callId,
        ...(toolName ? { toolName } : {}),
        output: { type: kind, value: output },
      },
    ],
  }
}

/** A local notice part, used when an agy reply carries one of the plugin's own lines. */
export function localNotice(text: string) {
  return { type: "text", text, providerOptions: LOCAL_NOTICE }
}

/** A background result OpenCode adds after a subagent or long Code Mode script. */
export function backgroundResult(
  text: string,
  source = "subagent",
  options: {
    readonly id?: string
    readonly sessionID?: string
    readonly description?: string
    readonly state?: string
  } = {},
) {
  const attributes = [`kind="${source}"`]
  if (options.id) attributes.push(`id="${options.id}"`)
  else attributes.push(`sessionID="${options.sessionID ?? "ses_child"}"`)
  attributes.push(`state="${options.state ?? "completed"}"`)
  if (options.description !== undefined) attributes.push(`description="${options.description}"`)
  return {
    type: "synthetic",
    text: `<background-result ${attributes.join(" ")}>\n${text}\n</background-result>`,
    metadata: {
      source,
      ...(options.id ? { jobID: options.id } : { childID: options.sessionID ?? "ses_child" }),
    },
  }
}
