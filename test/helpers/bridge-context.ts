// One fake OpenCode plugin context for the suite, with named knobs for the hooks the bridge reads.
import { Effect, Stream } from "effect"
import { userText } from "./conversation.js"

/** The directory every bridge test starts in; a session may move to its own OpenCode directory. */
export const BRIDGE_TEST_CWD = "/tmp/acp-test-dir"

export interface FakeBridgeContextOptions {
  readonly storage?: Record<string, unknown>
  readonly cwd?: string
  /** The stored conversation; may throw, and the bridge then sees a failed lookup. */
  readonly sessionContext?: () => unknown
  /** The session's OpenCode info; may throw, and the bridge then sees a failed lookup. */
  readonly sessionInfo?: (sessionID: string) => unknown
  readonly sessionUpdate?: (input: unknown) => void
  readonly permission?: Record<string, any>
  readonly form?: Record<string, any>
  /** OpenCode references for the session's directory; may throw. */
  readonly references?: () => unknown
  /** The agent's permission rules, as `ctx.agent.get` returns them; may throw. */
  readonly agentRules?: (agentID: string) => unknown
}

const BRIDGE_CONTEXT_KEYS = new Set([
  "agentRules",
  "storage",
  "cwd",
  "sessionContext",
  "sessionInfo",
  "sessionUpdate",
  "permission",
  "form",
  "references",
])

function named(options: FakeBridgeContextOptions | Record<string, unknown>): FakeBridgeContextOptions {
  return Object.keys(options).some((key) => BRIDGE_CONTEXT_KEYS.has(key))
    ? (options as FakeBridgeContextOptions)
    : { storage: options as Record<string, unknown> }
}

function attempted<T>(read: () => T) {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(read())
    } catch (error) {
      return Effect.fail(error)
    }
  })
}

export function fakeBridgeContext(options: FakeBridgeContextOptions | Record<string, unknown> = {}) {
  const opts = named(options)
  const cwd = opts.cwd ?? BRIDGE_TEST_CWD
  const store = new Map<string, unknown>(Object.entries(opts.storage ?? {}))
  const ctx: any = {
    location: { directory: cwd },
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
      remove: (key: string) => Effect.sync(() => void store.delete(key)),
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        attempted(() => opts.sessionInfo?.(sessionID) ?? { location: { directory: cwd } }),
      context: () => attempted(() => opts.sessionContext?.() ?? []),
      update: (input: unknown) => Effect.sync(() => opts.sessionUpdate?.(input)),
    },
    permission: {
      assert: () => Effect.void,
      list: () => Effect.succeed([]),
      reply: () => Effect.void,
      ...(opts.permission ?? {}),
    },
    // OpenCode's event stream: nothing is published here, so a wait on an event ends only by being aborted.
    event: { subscribe: () => Stream.never },
    reference: {
      list: () => attempted(() => opts.references?.() ?? { data: [] }),
    },
    agent: {
      get: ({ agentID }: { agentID: string }) =>
        attempted(() => ({ location: { directory: cwd }, data: { permissions: opts.agentRules?.(agentID) ?? [] } })),
    },
  }
  if (opts.form) ctx.session.form = opts.form
  return ctx
}

export async function readStreamParts(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

/** One turn of `model` for a conversation, read to its end: the parts OpenCode would see. */
export async function runTurn(
  bridge: { createLanguageModel(model: string): any },
  model: string,
  sessionID: string,
  prompt: string | readonly unknown[],
) {
  const { stream } = await bridge.createLanguageModel(model).doStream({
    prompt: typeof prompt === "string" ? [userText(prompt)] : prompt,
    headers: { "x-opencode-session-id": sessionID },
  })
  return readStreamParts(stream)
}

export async function waitUntil(cond: () => boolean, ms = 5000): Promise<void> {
  const startedAt = Date.now()
  while (!cond()) {
    if (Date.now() - startedAt > ms) throw new Error("timed out waiting for background warm")
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** The provider error a turn ended with (OpenCode classifies it by `statusCode`), or undefined. */
export function providerErrorOf(
  parts: readonly any[],
): { readonly statusCode?: number; readonly isRetryable: boolean; readonly message: string } | undefined {
  return parts.find((p) => p.type === "error")?.error
}

/** A compact view of a turn's parts: `[type, value]` pairs, for one assertion per outcome. */
export function partsOutcome(parts: readonly any[]): Array<[string, unknown]> {
  return parts.map((part) => {
    if (part.type === "text-delta") return ["text", part.delta]
    if (part.type === "reasoning-delta") return ["reasoning", part.delta]
    if (part.type === "tool-call") return ["tool-call", part.toolName]
    if (part.type === "finish") return ["finish", part.finishReason?.unified]
    if (part.type === "error") return ["error", part.error?.statusCode ?? part.error?.message]
    return [part.type, part]
  })
}
