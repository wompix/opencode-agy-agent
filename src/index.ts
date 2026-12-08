// Purpose: registers the Antigravity provider with OpenCode and wires its hooks to the bridge.
// Never: spawns agy itself, spends an agy turn on housekeeping (titles, compaction), or approves a permission.
// Invariants: every path to agy goes through the bridge; an official provider under the same id wins and this plugin
// steps aside; the model catalogue is refreshed lazily, so nothing starts agy for people who do not use it.
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import {
  ACP_PROVIDER_ID,
  type AcpDiscoveredModel,
  applyRetryPolicy,
  DEFAULT_MODEL_LIMITS,
  EXECUTION_EVENT_TYPES,
  EXECUTION_STARTED_EVENT,
  isOwnCredentialEvent,
  localCompactionSummary,
  SESSION_CHANGE_EVENT_TYPES,
  SESSION_CHANGE_EVENTS,
  SESSION_END_EVENT_TYPES,
  SESSION_END_EVENTS,
  SessionBridgeManager,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "./bridge/index.js"
import { PROVIDER_PACKAGE, shouldDeferToExisting } from "./conflict.js"

const CONFIG_REFRESH_DEBOUNCE = "2 seconds"
const CONFIG_REFRESH_MIN_AGE_MS = 5 * 60 * 1000

/** OpenCode's provider and model records, as `provider.transform` accepts them. */
type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]
type ProviderInfo = Parameters<ProviderEditor["add"]>[0]["info"]
/** OpenCode brands its ids; ours is a plain constant shared with the TUI part, hence the one cast. */
const PROVIDER_ID = ACP_PROVIDER_ID as ProviderInfo["id"]

/**
 * The provider whose own OpenCode definition describes an agy model: the model's maker. agy's model ids are the
 * makers' ids (`gemini-4-neon` at `google`, `claude-opus-5-5` at `anthropic`), so the lookup is exact.
 */
export function makerProviderFor(modelId: string): string | undefined {
  const id = modelId.trim().toLowerCase()
  if (id.startsWith("gemini-")) return "google"
  if (id.startsWith("claude-")) return "anthropic"
  return undefined
}

/** The parts of the maker's model definition an agy model inherits. */
export interface ReferenceModel {
  readonly family?: string
  readonly time?: { readonly released?: number }
  readonly cost?: readonly unknown[]
  readonly limit?: { readonly context?: number; readonly input?: number; readonly output?: number }
}

/** A provider's source definitions, as `provider.transform`'s editor lists them (inactive providers included). */
export interface SourceRecord {
  readonly provider: { readonly id: string }
  readonly models: ReadonlyMap<string, unknown>
}

/**
 * The OpenCode definition an agy model takes its metadata from, found by exact model id:
 * 1. its known maker's definition (`makerProviderFor`), when that provider lists the id;
 * 2. otherwise, for a model from a maker not known here or not yet listed there, any providers' definitions of the
 *    same id, but only when they all agree on limits and rates (a reseller's differing copy makes it unknown, never
 *    a guess).
 * Undefined when nothing matches; the caller then keeps default limits and unknown rates.
 */
export function referenceModelFor(modelId: string, sources: readonly SourceRecord[]): ReferenceModel | undefined {
  const maker = makerProviderFor(modelId)
  if (maker) {
    const makerDefinition = sources.find((record) => record.provider.id === maker)?.models.get(modelId)
    if (makerDefinition) return makerDefinition as ReferenceModel
  }
  const listings = sources
    .filter((record) => record.provider.id !== ACP_PROVIDER_ID)
    .map((record) => record.models.get(modelId) as ReferenceModel | undefined)
    .filter((model): model is ReferenceModel => model !== undefined)
  if (listings.length === 0) return undefined
  const firstSignature = metadataSignature(listings[0])
  return listings.every((model) => metadataSignature(model) === firstSignature) ? listings[0] : undefined
}

/**
 * OpenCode model entries for agy's models. Name, variants and capabilities come from agy (what it actually accepts:
 * text and images, tools, no temperature). Family, release date, limits and rates come from the maker's own OpenCode
 * definition of the same model (`reference`), the models.dev data OpenCode builds its own providers from. A model
 * with no such definition (orchestrators, a model models.dev does not know yet) keeps the documented Gemini default
 * limits and unknown rates. Rates are display only: Antigravity turns spend plan quota.
 */
export function buildModelEntries(
  models: readonly AcpDiscoveredModel[],
  bridgeGeneration: string,
  reference: (modelId: string) => ReferenceModel | undefined = () => undefined,
  // Loose on purpose: ids, family, variant ids and the inherited rates are OpenCode-branded types, and the rates are
  // passed through untouched from OpenCode's own definitions. Typed once where they enter `editor.add`.
  // biome-ignore lint/suspicious/noExplicitAny: OpenCode-branded fields, typed where they enter `editor.add` (above)
): any[] {
  return models.map((model) => {
    const definition = reference(model.id)
    const { context, input, output } = definition?.limit ?? {}
    const limit = {
      context: finite(context) ? context : DEFAULT_MODEL_LIMITS.context,
      ...(finite(input) ? { input } : {}),
      output: finite(output) ? output : DEFAULT_MODEL_LIMITS.output,
    }
    const referenceCost = definition?.cost
    const cost = Array.isArray(referenceCost) && referenceCost.length > 0 ? referenceCost : []
    const released = definition?.time?.released
    return {
      id: model.id,
      modelID: model.id,
      providerID: ACP_PROVIDER_ID,
      type: "chat",
      family: definition?.family ?? model.family ?? model.id,
      name: model.name,
      package: PROVIDER_PACKAGE,
      // Per-bridge-generation marker. OpenCode caches LanguageModelV3 objects keyed by {providerID, id, modelID,
      // package, settings, headers, body, limit} and never evicts on plugin reload, so a reloaded plugin would
      // otherwise keep resolving to the disposed bridge's stale LM. Bumping this inert settings field forces a cache
      // miss so turns resolve to the live bridge. Ignored semantically (our sdk/language hooks override everything).
      settings: {
        antigravityBridgeGeneration: bridgeGeneration,
        // No `compaction` setting on purpose: OpenCode rejects `native` compaction for AI SDK providers when it
        // resolves the model, which fails every request. Compaction keeps OpenCode's default and is answered by the
        // local `compaction` hook below, so it never costs an agy turn.
      },
      capabilities: {
        tools: true,
        input: ["text", "image"],
        output: ["text"],
        // Sampling temperature is not part of the ACP surface, so do not offer a control that cannot be honoured.
        temperature: false,
      },
      variants: model.variants.map((variant) => ({ id: variant.id })),
      time: { released: finite(released) ? released : 0 },
      cost,
      status: "active",
      enabled: true,
      limit,
    }
  })
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      // The plugin's own Effect context carries OpenCode's logger; logs from callbacks run with it.
      const effectContext = yield* Effect.context<never>()
      const bridge = new SessionBridgeManager(ctx, ctx.location.directory, {
        log: (message, meta) => {
          Effect.runForkWith(effectContext)(Effect.logInfo(message, meta))
        },
        runEffect: (effect, options) => Effect.runPromiseWith(effectContext)(effect, options),
        onCatalogChanged: () => {
          // A model appeared or went away: reload the provider, so the picker shows agy's current models without a
          // restart. The reload reruns the transform below, which reads each model's metadata afresh.
          void Effect.runPromiseWith(effectContext)(ctx.provider.reload()).catch(() => {})
        },
      })

      yield* Effect.addFinalizer(() => Effect.promise(() => bridge.disposeAll()))

      // Idle release follows OpenCode's own busy/idle signal: a session's process is released 15 minutes after
      // OpenCode reports its execution ended, and never while one runs. Nothing polls. Releasing keeps the stored agy
      // session id, so resuming is transparent.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: EXECUTION_EVENT_TYPES }).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              const sessionID = event.data.sessionID
              if (typeof sessionID !== "string" || sessionID.length === 0) return
              // Caught inside: a throw would be a defect that ends this subscription for good.
              try {
                if (event.type === EXECUTION_STARTED_EVENT) bridge.noteExecutionStarted(sessionID)
                else bridge.noteExecutionEnded(sessionID)
              } catch {}
            }),
          ),
          Effect.catch(() => Effect.void),
        ),
      )

      // OpenCode reports where it stored each tool call as it reads it from the stream. agy's permission requests use
      // it to show their prompt on the call's row, as OpenCode's own tools do, without polling for it (D20).
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.tool.input.started"] }).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              // Caught inside: a throw would be a defect that ends this subscription for good.
              try {
                bridge.noteToolRow(String(event.data.sessionID), event.data.id, String(event.data.assistantMessageID))
              } catch {}
            }),
          ),
          Effect.catch(() => Effect.void),
        ),
      )

      const catalogCache = yield* Effect.promise(() => bridge.loadCachedModels())

      // Tell the local usage sidebar and info hub this provider is in use, with the plan tier and block state
      // restored from the cache above. Display-only; see status-file.ts.
      yield* Effect.promise(() => bridge.publishStatus())

      // Account switches invalidate what we know about the account: the tier and model list both come from the
      // signed-in identity, so re-discover rather than keep serving the previous account's catalogue.
      //
      // Note this is the host's `credential.switched` event, not the host's "active connection" notion: this provider
      // authenticates inside `agy` with its own sign-in, so it deliberately has no host integration and
      // `integration.connection.active()` would always report nothing.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["credential.switched"] }).pipe(
          Stream.runForEach((event) =>
            !isOwnCredentialEvent(event)
              ? Effect.void
              : Effect.promise(async () => {
                  await bridge.resetAccountState()
                  await bridge.refreshModelsInBackground()
                }).pipe(Effect.catch(() => Effect.void)),
          ),
          Effect.catch(() => Effect.void),
        ),
      )

      // Config edits can change which models apply. Once Antigravity is in use, refresh the catalogue when it is
      // older than five minutes; a burst of edits produces one refresh. Before first use nothing runs (no agy
      // launch).
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["config.updated"] }).pipe(
          Stream.debounce(CONFIG_REFRESH_DEBOUNCE),
          Stream.runForEach(() =>
            !bridge.hasBeenUsed()
              ? Effect.void
              : Effect.promise(() => bridge.refreshModelsInBackground({ maxAgeMs: CONFIG_REFRESH_MIN_AGE_MS })).pipe(
                  Effect.catch(() => Effect.void),
                ),
          ),
          Effect.catch(() => Effect.void),
        ),
      )

      let deferralLogged = false
      yield* ctx.provider.transform((editor) => {
        const existing = editor.get(ACP_PROVIDER_ID)
        // An official provider under the same id wins: step aside instead of replacing it.
        if (shouldDeferToExisting(existing)) {
          if (!deferralLogged) {
            deferralLogged = true
            Effect.runSync(
              Effect.logWarning("opencode-agy-agent: another provider already uses this id; stepping aside", {
                providerID: ACP_PROVIDER_ID,
              }),
            )
          }
          return
        }
        if (existing) {
          editor.remove(ACP_PROVIDER_ID)
        }
        editor.add({
          info: {
            id: PROVIDER_ID,
            name: "Antigravity",
            activation: "enabled",
            package: PROVIDER_PACKAGE,
          },
          // Each model's metadata comes from OpenCode's own definitions in this same editor: the models.dev data
          // OpenCode builds its built-in providers from, present even when that provider is not connected. When
          // models.dev refreshes, OpenCode reloads providers, which reruns this transform.
          models: buildModelEntries(bridge.getModels(), bridgeGeneration, (modelId) =>
            referenceModelFor(modelId, editor.list()),
          ),
        })
      })

      // Both sdk and language AISDK hooks are required for the `aisdk:` provider package
      yield* ctx.aisdk.hook(
        "sdk",
        (input) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => bridge.createLanguageModel(id),
            }
          }),
        { providerID: ACP_PROVIDER_ID },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input) =>
          Effect.sync(() => {
            const id = String(input.model.modelID ?? input.model.id)
            input.language = bridge.createLanguageModel(id)
          }),
        { providerID: ACP_PROVIDER_ID },
      )

      // No OpenCode prompt reaches agy. Snapshot the live tool catalog for the Code Mode MCP relay, then always
      // clear outer system instructions. `input.tools` is preserved so `mcp_oc_*` round-trips are permitted
      // (schemas are never injected).
      yield* ctx.session.hook("context", (input) =>
        Effect.sync(() => {
          if (input.model.providerID === ACP_PROVIDER_ID) {
            sanitizeForAcpModel(input.messages)
            // R10: where the prompt came from (a person, an automation, a watch) is in the latest user message.
            const latestUser = [...input.messages].reverse().find((message) => message.role === "user")
            bridge.notePromptMetadata(input.sessionID, latestUser?.metadata)
            bridge.updateContextSnapshot(input.sessionID, {
              systemText: "",
              agent: input.agent,
              tools: input.tools,
            })
            input.system = []
            // `input.tools` stays intact: OpenCode needs it so `mcp_oc_*` tool-call round-trips (e.g. `execute`)
            // are permitted (our `doStream` ignores `options.tools` and never injects schemas).
          } else {
            sanitizeForNonAcpModel(input.messages)
          }
        }),
      )

      // Pass exact sessionID, request kind, and selected variant into LanguageModelV3.doStream via headers
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.sync(() => {
            Object.assign(input.headers, requestIdentity(input))
          }),
        { providerID: ACP_PROVIDER_ID },
      )

      // Native retry policy: OpenCode never retries a failed Antigravity request on its own (see applyRetryPolicy).
      //
      // Deliberately UNscoped and guarded inside the callback instead of using `{ providerID }`: the host filters
      // scoped hooks by resolving the provider from `event.model.providerID`, and if that ever fails to resolve, a
      // scoped hook is skipped silently — removing the protection exactly when it matters. Guarding here fails the
      // safe way: a non-ACP model is ignored explicitly, and an ACP model is still protected.
      yield* ctx.session.hook("retry", (input) =>
        Effect.sync(() => {
          applyRetryPolicy(input)
        }),
      )

      // Compaction is answered locally: agy keeps the conversation's full context and manages its own window, so a
      // model summary would spend quota on housekeeping and, with a reset, lose context. OpenCode records the result
      // like any compaction and makes no model request. Unscoped on purpose: OpenCode may route compaction to a
      // separate compaction model, and any conversation agy holds is answered locally whichever model would run it
      // (another model also cannot read agy's provider-executed tool history).
      yield* ctx.session.hook("compaction", (input) =>
        Effect.promise(async () => {
          if (input.result) return
          const agyConversation =
            input.model.providerID === ACP_PROVIDER_ID ||
            (await bridge.hasAgySession(input.sessionID).catch(() => false))
          if (!agyConversation) return
          const isConversation = await bridge.conversationFilter(input.sessionID)
          input.result = { summary: localCompactionSummary(input.messages, undefined, isConversation) }
        }),
      )

      // OpenCode owns titles: it asks once, at the first prompt of an untitled conversation, applies the answer only if
      // nobody renamed the conversation meanwhile, and never asks again (so switching models later changes nothing).
      // agy generates a title for a new conversation on its own (F31), so for a conversation that runs on agy this
      // hands OpenCode that title and no model is asked, not even a separate title model. Unscoped on purpose: the
      // title model may be another provider's. When agy's title does not arrive, another title model runs as
      // configured, and an Antigravity title model gets a local title instead: never an agy turn on housekeeping (R6).
      yield* ctx.session.hook("title", (input) => Effect.promise((signal) => answerTitleRequest(input, bridge, signal)))

      // Refresh when the cached catalogue is old, or when the plan tier is still unknown: a cache written before
      // tiers were captured is otherwise fresh for hours and would keep the usage sidebar and info hub without a
      // plan name until the first message. A tier-less account (API key) pays one short discovery per start, the same
      // cost as a stale refresh.
      if (catalogCache.stale || bridge.needsTierLookup()) {
        yield* Effect.forkScoped(
          Effect.promise(() => bridge.refreshModelsInBackground({ force: !catalogCache.stale })).pipe(
            Effect.catch(() => Effect.void),
          ),
        )
      }

      // Forks stay OpenCode's: it copies the conversation. When the copy runs through the parent's latest message,
      // the child's first turn forks agy's own session too, keeping agy's full context instead of a text handoff.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.forked"] }).pipe(
          Stream.runForEach((event) =>
            // A rejected promise is a defect that would end this subscription, so failures are caught inside: a fork
            // that cannot be mirrored simply starts fresh with the text handoff.
            Effect.promise(async () => {
              try {
                const { sessionID, parentID, boundary } = event.data
                if (boundary.type !== "through" || !(await bridge.hasAgySession(parentID))) return
                const parentMessages = await Effect.runPromiseWith(effectContext)(
                  ctx.session.context({ sessionID: parentID }),
                )
                await bridge.noteFork({
                  sessionID,
                  parentID,
                  throughLatestMessage: parentMessages.at(-1)?.id === boundary.messageID,
                })
              } catch {}
            }),
          ),
          Effect.catch(() => Effect.void),
        ),
      )

      // Esc and failures end the running turn; deleting a conversation ends its agy process. Compaction deliberately
      // does not reset agy: agy keeps the full conversation and manages its own window, and a reset would trade that
      // context for a capped text handoff resent as new input.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: SESSION_END_EVENT_TYPES }).pipe(
          Stream.runForEach((event) => {
            const sessionID = event.data.sessionID
            const reason = SESSION_END_EVENTS[event.type]
            // A deleted conversation is handled even when not loaded here: its stored agy id must go too.
            const relevant = reason === "deleted" || bridge.hasSession(sessionID)
            if (typeof sessionID !== "string" || sessionID.length === 0 || !reason || !relevant) return Effect.void
            // Caught inside: a rejected promise would be a defect that ends this subscription for good, and every
            // later deletion would then leave its agy process running.
            return Effect.promise(() => bridge.disposeSession(sessionID, reason).catch(() => {}))
          }),
          Effect.catch(() => Effect.void),
        ),
      )

      // Reverting the conversation or moving it to another directory leaves agy's session out of step with it: set it
      // aside, so the person's next message starts a fresh one with the remaining history as text. Sends nothing now.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: SESSION_CHANGE_EVENT_TYPES }).pipe(
          Stream.runForEach((event) => {
            const sessionID = event.data.sessionID
            if (typeof sessionID !== "string" || sessionID.length === 0) return Effect.void
            // Caught inside: a rejected promise would end this subscription for good.
            return Effect.promise(() =>
              bridge.realignSession(sessionID, SESSION_CHANGE_EVENTS[event.type]).catch(() => {}),
            )
          }),
          Effect.catch(() => Effect.void),
        ),
      )

      yield* Effect.logInfo("opencode-agy-agent loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})

/** Who is asking, in the headers `doStream` reads back: the session, what kind of request, the agent and the variant. */
function requestIdentity(input: {
  readonly sessionID: string
  readonly kind: string
  readonly agent: string
  readonly model: { readonly variant?: string }
}): Record<string, string> {
  return {
    "x-opencode-session-id": input.sessionID,
    "x-opencode-request-kind": input.kind,
    "x-opencode-agent": input.agent,
    "x-opencode-variant": input.model.variant ?? "",
  }
}

function metadataSignature(model: ReferenceModel): string {
  return JSON.stringify([model.limit?.context, model.limit?.output, model.cost ?? []])
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

/** Text parts of a message, as plain strings. */
function textPartsOf(message: { readonly content?: unknown }): string[] {
  if (!Array.isArray(message.content)) return []
  return message.content.flatMap((part) => {
    const typed = part as { readonly type?: unknown; readonly text?: unknown } | null
    return typed?.type === "text" && typeof typed.text === "string" ? [typed.text] : []
  })
}

/** The title used when a title request carries no message at all, so it still never reaches an Antigravity model. */
const LOCAL_TITLE_FALLBACK = "Antigravity conversation"

/** OpenCode's title request, as the `title` hook sees it. */
export interface TitleRequest {
  readonly sessionID: string
  readonly model: { readonly providerID: string }
  readonly messages: readonly unknown[]
  result?: string
}

/** What answering a title request needs from the bridge. */
export interface TitleSources {
  conversationProvider(sessionID: string): Promise<string | undefined>
  waitForAgyTitle(sessionID: string, options?: { readonly signal?: AbortSignal }): Promise<string | undefined>
}

/**
 * Answers OpenCode's title request (the `title` hook): agy's own title when the conversation runs on agy; else, when
 * the title model is an Antigravity model, a local title; else nothing, and OpenCode asks its title model.
 */
export async function answerTitleRequest(
  input: TitleRequest,
  sources: TitleSources,
  signal?: AbortSignal,
): Promise<void> {
  if (input.result) return
  const titleModelIsAgy = input.model.providerID === ACP_PROVIDER_ID
  const conversationProvider = await sources.conversationProvider(input.sessionID)
  // A conversation without its own model is titled with its provider's models unless a title model is set, so an
  // Antigravity title model is then the sign that the conversation runs on agy.
  const conversationIsAgy = conversationProvider ? conversationProvider === ACP_PROVIDER_ID : titleModelIsAgy
  if (conversationIsAgy) {
    const agyTitle = await sources.waitForAgyTitle(input.sessionID, { signal })
    if (agyTitle) {
      input.result = agyTitle
      return
    }
  }
  if (titleModelIsAgy) input.result = summarizeTitleFromMessages(input.messages) ?? LOCAL_TITLE_FALLBACK
}

/**
 * The person's own words in OpenCode's title request. OpenCode does not send the first message as is: it frames it
 * ("Here is the first message of the conversation: <message>…</message> Reply with only the title."), and when it
 * renames a titled conversation it sends `<conversation>Original request: … Recent conversation: …</conversation>`.
 * Text without either frame is returned unchanged.
 */
export function unwrapTitleRequest(text: string): string {
  const message = between(text, "<message>", "</message>")
  if (message !== undefined) return message
  const conversation = between(text, "<conversation>", "</conversation>")
  if (conversation === undefined) return text
  const original = conversation.replace(/^\s*Original request:/, "")
  const recent = original.indexOf("\n\nRecent conversation:")
  return recent >= 0 ? original.slice(0, recent) : original
}

/** The text between the first `open` and the last `close` (the person's text may contain either), if both exist. */
function between(text: string, open: string, close: string): string | undefined {
  const start = text.indexOf(open)
  const end = text.lastIndexOf(close)
  return start >= 0 && end >= start + open.length ? text.slice(start + open.length, end) : undefined
}

/**
 * A local title from the first message a person wrote, out of OpenCode's framed title request: its text on one line,
 * cut to 60 characters. Undefined only when the request carries no message from a person.
 */
export function summarizeTitleFromMessages(messages: readonly unknown[]): string | undefined {
  const people = messages
    .map((message) => message as { readonly role?: unknown; readonly content?: unknown } | null)
    .filter((message): message is { readonly role?: unknown; readonly content?: unknown } => message?.role === "user")
  const firstPersonText = people
    .map((message) => unwrapTitleRequest(textPartsOf(message).join("\n")).replace(/\s+/g, " ").trim())
    .find((text) => text.length > 0)
  // Only attachments, no text (OpenCode then frames an empty message): still answered here, so the title never goes
  // to an Antigravity model.
  if (firstPersonText === undefined) return people.length > 0 ? "Attachment" : undefined
  // Cut by character, not UTF-16 unit, so an emoji at the cut is never split in half.
  const characters = Array.from(firstPersonText)
  return characters.length > 60 ? `${characters.slice(0, 57).join("")}...` : firstPersonText
}
