// R10, "keep a human in the driver's seat": Antigravity only answers prompts a person sent.
// Never: sends agy a turn for a scheduled automation, an event watch, OpenCode's programmatic generation, or a
// subagent session (whose prompts another agent writes, which would make agy a worker for an external agent loop).
// The whole policy lives in `isHumanDriven`, so it can be tightened or loosened in one place with its tests.
// Signals come from OpenCode itself: the request kind (`model.request` hook), the metadata of the latest user message
// (`context` hook), which automations (`metadata.automation`) and watches (`metadata.source`) set, and the session's
// `parentID`, which only subagent child sessions have (forks carry a separate `fork` field and stay allowed).
// The readers at the end of this file turn OpenCode's stored conversation into those signals.
import type { Plugin } from "@opencode/plugin/effect"
import type { Effect } from "effect"

/** OpenCode's `SessionRequestKind`; undefined when the host did not say (treated as a person's prompt). */
export type RequestKind = "primary" | "compaction" | "title" | "generate" | (string & {})

export interface PromptOrigin {
  readonly kind: RequestKind | undefined
  /** Metadata of the latest user message in the conversation, as OpenCode stored it. */
  readonly promptMetadata: Readonly<Record<string, unknown>> | undefined
  /** True for a subagent child session (OpenCode `Session.Info.parentID`). */
  readonly childSession: boolean
}

export type HumanCheck = { readonly allowed: true } | { readonly allowed: false; readonly source: string }

export function isHumanDriven(origin: PromptOrigin): HumanCheck {
  if (origin.kind !== undefined && origin.kind !== "primary") {
    return { allowed: false, source: `an OpenCode "${origin.kind}" request` }
  }
  const metadata = origin.promptMetadata
  const automation = metadata?.automation
  if (automation !== undefined && automation !== null) {
    const name = (automation as { readonly name?: unknown }).name
    return { allowed: false, source: typeof name === "string" && name ? `the automation "${name}"` : "an automation" }
  }
  if (metadata?.source === "console.watch") return { allowed: false, source: "an event watch" }
  if (origin.childSession) {
    return { allowed: false, source: "a subagent session, whose prompts another agent writes rather than a person" }
  }
  return { allowed: true }
}

/** The newest prompt-like message OpenCode stored for the conversation: a person's (`user`) or its own (`synthetic`). */
export interface LatestPrompt {
  readonly type: string
  readonly description?: string
  /** OpenCode's notice that background work finished (`isBackgroundResult`). */
  readonly background?: boolean
}

/**
 * OpenCode's notice that background work finished: a subagent, a Code Mode script past its timeout, a background
 * shell or media job. Stored as a `synthetic` message in OpenCode's `<background-result kind=...>` format, with the
 * job's `metadata.source` (core/src/session/background-result.ts and its callers).
 */
export function isBackgroundResult(message: {
  readonly type: string
  readonly text?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}): boolean {
  return (
    message.type === "synthetic" &&
    typeof message.metadata?.source === "string" &&
    (message.text ?? "").startsWith("<background-result ")
  )
}

/**
 * A new agy turn starts only from a message a person wrote. OpenCode adds messages of its own as `synthetic`, and
 * hands them to the model as user messages: a continuation after an output limit, a resume after a restart, the
 * instructions it discovered. None of them may start an agy turn. Undefined means OpenCode stored no such message;
 * a lookup that failed is refused by the caller before this is asked (R10 fails closed).
 */
export function isPersonsPrompt(latest: LatestPrompt | undefined): HumanCheck {
  if (latest?.type !== "synthetic") return { allowed: true }
  return {
    allowed: false,
    source: latest.description ? `OpenCode itself ("${latest.description}")` : "OpenCode itself, not a person",
  }
}

export function notHumanDrivenMessage(source: string): string {
  return (
    `Antigravity is only used for prompts a person sends, and this one came from ${source}, so nothing was sent to ` +
    "Antigravity. Use a model from another provider for unattended work and for subagents."
  )
}

/** The conversation as `ctx.session.context` returns it: OpenCode's stored messages, with their types. */
export type StoredMessages = Effect.Success<ReturnType<Plugin.Context["session"]["context"]>>

/** The newest `user` or `synthetic` message OpenCode stored; undefined when there is none or no lookup. */
export function latestPromptOf(stored: StoredMessages | undefined): LatestPrompt | undefined {
  const latest = stored?.findLast((m) => m.type === "user" || m.type === "synthetic")
  if (!latest) return undefined
  if (latest.type === "user") return { type: latest.type }
  return { type: latest.type, description: latest.description, background: isBackgroundResult(latest) }
}

/** The texts of the background results OpenCode stored: what `backgroundResultsBefore` may pass on. */
export function backgroundTextsOf(stored: StoredMessages | undefined): ReadonlySet<string> {
  return new Set(
    (stored ?? []).flatMap((m) => (m.type === "synthetic" && isBackgroundResult(m) ? [m.text.trim()] : [])),
  )
}

/**
 * Which user-role messages of a request are conversation: those OpenCode stored as a person's message or a background
 * result, by text. Undefined (every one counts) when the stored conversation could not be read, as for D5's lookups.
 */
export function conversationOf(stored: StoredMessages | undefined): ((text: string) => boolean) | undefined {
  if (!stored) return undefined
  const texts = new Set(
    stored.flatMap((m) =>
      m.type === "user" || (m.type === "synthetic" && isBackgroundResult(m)) ? [m.text.trim()] : [],
    ),
  )
  return (text) => texts.has(text)
}

/** OpenCode's automatic resume after a restart, as R10 sees it when only its wording identifies it. */
export const RESTART_RESUME: LatestPrompt = { type: "synthetic", description: "Continuing after restart" }

/** The request kind OpenCode passed through the `model.request` hook (see index.ts). */
export function requestKind(headers: Record<string, string | undefined>): RequestKind | undefined {
  const kind = headers["x-opencode-request-kind"]
  return typeof kind === "string" && kind.length > 0 ? kind : undefined
}
