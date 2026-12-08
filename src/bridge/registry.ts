import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Schema } from "effect"
import { readAgyToolPermission } from "../acp/agy-settings.js"
import { discoverAcpModels, resolveAcpModelTarget } from "../acp/catalog.js"
import { AcpProcess, type AcpProcessOptions, AgyNotFoundError } from "../acp/process.js"
import type {
  AcpConfigOption,
  AcpDiscoveredModel,
  AcpElicitationRequestParams,
  AcpElicitationResponse,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
  AcpPromptResult,
  AcpSessionUpdate,
} from "../acp/protocol.js"
import { type McpCallToolResult, McpRelayServer } from "../mcp-relay.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  backgroundResultsBefore,
  buildCatchUpPromptBlocks,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractToolResultsFromPrompt,
  hasUnseenNonAcpAssistantHistory,
  isRestartResume,
  messagesAfterToolResults,
  messageTextOf,
  steerBlocks,
  withoutImages,
  withoutSystem,
} from "../prompt/history.js"
import { writeStatusFile } from "../status-file.js"
import {
  type AccessBlock,
  type AccessClearedBy,
  AccessGate,
  askToRetryAfterBlock,
  isAccessDeniedError,
} from "./access.js"
import { type AgyRequestDeps, answerElicitation, answerPermissionRequest } from "./agy-requests.js"
import { type AccountTier, ModelCatalogStore, resetCatalogStateForTests } from "./catalog-store.js"
import { type FormDeps, formDepsFrom } from "./forms.js"
import {
  backgroundTextsOf,
  conversationOf,
  isBackgroundResult,
  isHumanDriven,
  isPersonsPrompt,
  latestPromptOf,
  notHumanDrivenMessage,
  RESTART_RESUME,
  requestKind,
  type StoredMessages,
} from "./human.js"
import { SessionLifecycle, settlesInTime, withdrawOpenAsks } from "./lifecycle.js"
import {
  accessBlockedStream,
  agyFailure,
  antigravityError,
  BACKGROUND_RESULT_HELD,
  BLOCK_STATE_UNREADABLE,
  errorStream,
  isSignedOutError,
  NO_CONVERSATION,
  NOT_CONFIRMED,
  pluginDisposedStream,
  SIGNED_OUT_MESSAGE,
  STEER_UNCONFIRMED_NOTE,
  toolPermissionNotice,
} from "./messages.js"
import { modeForAgent, type PermissionSource } from "./permissions.js"
import { MAX_IDLE_PROC_MS, ProcessPool } from "./process-pool.js"
import { answerDispatchedCalls, flushWhenAllArrived, relayToolCall } from "./relay-calls.js"
import { type BridgeSession, clearAcpIdentity, type EnsuredSession, type SessionDisposeReason } from "./session.js"
import { openCodeSessionID, PluginDisposedError, SessionStarter } from "./session-start.js"
import {
  advancePrompt,
  collectStream,
  createImmediateTextStream,
  emitTextBlock,
  endTurnWithError,
  finishControllerWithError,
  newTurn,
  promptIsOver,
  type Turn,
} from "./stream.js"
import { AgyTitles } from "./titles.js"
import { antigravitySubagentRefusal, buildDescriptors, relayedToolsSignature, toolSetSignature } from "./tools.js"
import { TurnEvents } from "./turn-events.js"

/** OpenCode's branded agent name, as `permission.assert` expects it. */
type OpenCodeAgentName = Parameters<Plugin.Context["permission"]["assert"]>[0]["agent"]
/** OpenCode's branded agent id, as `ctx.agent.get` takes it. */
type OpenCodeAgentID = Parameters<Plugin.Context["agent"]["get"]>[0]["agentID"]

/** Account tier reported by agy in session `_meta.antigravity.tier`. */
export type { AccountTier }

const STORAGE_KEY_PREFIX = "opencode-agy-agent:session:"

const BLOCK_STORAGE_KEY = "opencode-agy-agent:blocked"

/** Resets kept landing while agy was being set up for a turn (each one restarts the setup): nothing was sent. */
const RESET_DURING_SETUP =
  "The conversation was reset several times while Antigravity was being set up, so nothing was sent. Send the message again."

/**
 * Failsafe only: the longest a permission request waits for OpenCode to report its tool row. The row normally arrives
 * within milliseconds through `session.tool.input.started`, and a step that ends stops the wait at once; this cap only
 * matters if OpenCode stopped publishing that event, so a prompt can never be held back for good.
 */
const TOOL_ROW_FAILSAFE_MS = 2_000

/** agy's Tool Permission, read once per OpenCode service process (`value` undefined: could not be known). */
let toolPermissionCheck: { readonly value: string | undefined } | undefined

/** The up-front Tool Permission note is said at most once per service process. */
let toolPermissionNoticeShown = false

export function resetSharedCatalogForTests(): void {
  resetCatalogStateForTests()
  toolPermissionCheck = undefined
  toolPermissionNoticeShown = false
}

export class SessionBridgeManager {
  readonly mcpRelay: McpRelayServer
  private sessions = new Map<string, BridgeSession>()
  /** What the account offers and its plan tier (see catalog-store.ts). */
  private readonly catalogStore: ModelCatalogStore
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private readonly access: AccessGate
  private readonly starter: SessionStarter
  private readonly lifecycle: SessionLifecycle
  private readonly turnEvents: TurnEvents
  private readonly log: (message: string, meta: Record<string, unknown>) => void
  private readonly run: <A, E>(effect: Effect.Effect<A, E>, options?: { readonly signal?: AbortSignal }) => Promise<A>
  /** ACP update kinds seen in this process; each is logged once (kind only, never content). */
  private readonly seenUpdateKinds = new Set<string>()
  private unaskedNoticeShown = false
  /** OpenCode has reported a tool row (`session.tool.input.started`) in this process, so waiting for one is safe. */
  private toolRowsReported = false
  private disposed = false
  /** Live agy processes and the ones stopped on purpose (see process-pool.ts). */
  private readonly procs = new ProcessPool()
  /** The titles agy generated, for OpenCode's title request (see titles.ts). */
  private readonly titles = new AgyTitles()
  private readonly idleReleaseMs: number

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    options?: {
      readonly onCatalogChanged?: () => void
      /**
       * Runs an OpenCode API effect inside the plugin's own Effect context, so calls made from agy's callbacks see the
       * same services as the plugin's setup. (It does not fix OpenCode 2.4.5 publishing plugin-created forms without
       * a location; see docs/DECISIONS.md D13.)
       */
      readonly runEffect?: <A, E>(
        effect: Effect.Effect<A, E>,
        options?: { readonly signal?: AbortSignal },
      ) => Promise<A>
      /** Writes to OpenCode's own log. Messages and metadata never carry prompt, file or command contents. */
      readonly log?: (message: string, meta: Record<string, unknown>) => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      /** Reads agy's Tool Permission setting; injectable for tests. Defaults to agy's settings file, read-only. */
      readonly readToolPermission?: () => string | undefined
      /** How long a process stays with nothing to do before it is released; tests shorten it. */
      readonly idleReleaseMs?: number
    },
  ) {
    this.idleReleaseMs = options?.idleReleaseMs ?? MAX_IDLE_PROC_MS
    this.run = options?.runEffect ?? ((effect, runOptions) => Effect.runPromise(effect, runOptions))
    this.log = (message, meta) => {
      try {
        options?.log?.(message, meta)
      } catch {}
    }
    this.access = new AccessGate(
      {
        read: () => this.run(this.ctx.storage.get(BLOCK_STORAGE_KEY)),
        write: (block) =>
          void this.run(
            this.ctx.storage
              .set(BLOCK_STORAGE_KEY, { reason: block.reason, since: block.since })
              .pipe(Effect.catch(() => Effect.void)),
          ),
        remove: () => this.run(this.ctx.storage.remove(BLOCK_STORAGE_KEY)),
      },
      () => this.writeStatus(),
    )
    this.catalogStore = new ModelCatalogStore({
      defaultCwd,
      storage: {
        get: (key) => this.run(this.ctx.storage.get(key)),
        // Plain JSON data; the readonly types are what keep Schema.Json from accepting it directly.
        set: (key, value) => this.run(this.ctx.storage.set(key, value as Schema.Json)),
        remove: (key) => this.run(this.ctx.storage.remove(key)),
      },
      discover:
        options?.discoverModels ??
        // The session discovery opens already carries the plan tier; keep it instead of dropping it.
        ((cwd) => discoverAcpModels(cwd, { onSession: (session) => this.catalogStore.captureTier(session) })),
      isBlocked: async () => {
        await this.access.load()
        return this.access.current() !== undefined || this.access.unknown()
      },
      onTierChanged: () => this.writeStatus(),
      onModelsChanged: () => {
        if (!this.disposed) options?.onCatalogChanged?.()
      },
    })
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    if (!toolPermissionCheck) {
      // Once per service process, at startup: a local file read, no agy process and no request.
      toolPermissionCheck = { value: (options?.readToolPermission ?? (() => readAgyToolPermission()))() }
      this.log("opencode-agy-agent: agy Tool Permission", { toolPermission: toolPermissionCheck.value ?? "unknown" })
    }
    this.mcpRelay = new McpRelayServer({
      getTools: (sessionID) => {
        const session = this.sessions.get(sessionID)
        return session?.contextSnapshot?.mcpDescriptors ?? []
      },
      callTool: (sessionID, toolName, args, signal) => this.handleIncomingMcpCall(sessionID, toolName, args, signal),
    })
    this.turnEvents = new TurnEvents({
      catalogStore: this.catalogStore,
      procs: this.procs,
      diag: (session, message) => this.diag(session, message),
      tripAccessBlock: (reason) => this.tripAccessBlock(reason),
      removeStoredId: (sessionID) => this.runStorageRemove(sessionID),
      noteUnaskedAction: (session, turn) => this.noteUnaskedAction(session, turn),
      noteUpdateKind: (kind) => this.noteUpdateKind(kind),
      noteTitle: (session, title) => this.titles.note(session.sessionID, title),
    })
    this.lifecycle = new SessionLifecycle({
      sessions: this.sessions,
      procs: this.procs,
      idleReleaseMs: this.idleReleaseMs,
      isDisposed: () => this.disposed,
      markDisposed: () => {
        this.disposed = true
      },
      removeStoredId: (sessionID) => this.runStorageRemove(sessionID),
      stopRelay: () => this.mcpRelay.stop(),
    })
    this.starter = new SessionStarter({
      ctx: this.ctx,
      run: this.run,
      mcpRelay: this.mcpRelay,
      procs: this.procs,
      catalogStore: this.catalogStore,
      sessions: this.sessions,
      storage: { get: (id) => this.runStorageGet(id), set: (id, acpId) => this.runStorageSet(id, acpId) },
      handlers: {
        onUpdate: (session, update) => this.handleAcpUpdate(session, update),
        onPermissionRequest: (session, params) => this.handlePermissionRequest(session, params),
        onElicitation: (session, params) => this.handleElicitation(session, params),
        onExit: (session, proc, code, signal, tail, byBridge) =>
          this.handleProcExit(session, proc, code, signal, tail, byBridge),
      },
      isDisposed: () => this.disposed,
      // Read through `this` on every spawn: tests replace `createProcFn` after construction.
      createProc: (options) => this.createProcFn(options),
      makeRoomForProc: () => this.lifecycle.makeRoomForProc(),
      diag: (session, message, err) => this.diag(session, message, err),
    })
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalogStore.models()
  }

  loadCachedModels(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    return this.catalogStore.loadCached()
  }

  getAccountTier(): AccountTier | undefined {
    return this.catalogStore.accountTier()
  }

  /** The tier is unknown and no discovery has asked agy for it yet in this process (worth one startup discovery). */
  needsTierLookup(): boolean {
    return this.catalogStore.needsTierLookup()
  }

  refreshModels(options?: {
    readonly force?: boolean
    readonly maxAgeMs?: number
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    return this.catalogStore.refresh(options)
  }

  resetAccountState(): Promise<void> {
    return this.catalogStore.resetAccount()
  }

  refreshModelsInBackground(options?: { readonly force?: boolean; readonly maxAgeMs?: number }): Promise<boolean> {
    return this.catalogStore.refreshInBackground(options)
  }

  /**
   * Shares the plan tier and the access-block flag with the local usage sidebar and info hub through
   * a small display-only file (see status-file.ts). Best effort: it never throws into a turn.
   */
  private writeStatus(): void {
    try {
      writeStatusFile({
        ...(this.catalogStore?.accountTier() ? { tier: this.catalogStore.accountTier() } : {}),
        blocked: this.access.current() !== undefined,
      })
    } catch {}
  }

  /**
   * Publishes the current status once state is hydrated. Waits for the persisted access block, so
   * a block that survived a restart is not reported as clear.
   */
  async publishStatus(): Promise<void> {
    try {
      await this.access.load()
    } catch {}
    this.writeStatus()
  }

  /** Whether any Antigravity request has reached this plugin instance; model refreshes on config edits wait for it. */
  hasBeenUsed(): boolean {
    return this.sessions.size > 0
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  /** Restores a persisted access block; shared by concurrent callers. */
  private loadPersistedBlock(): Promise<void> {
    return this.access.load()
  }

  private tripAccessBlock(reason: string): AccessBlock {
    return this.access.trip(reason)
  }

  /** Clears the access block: only for an explicit human decision or an account change, never on a timer. */
  async clearAccessBlock(by: AccessClearedBy = "user-retry"): Promise<void> {
    await this.access.clear(by)
  }

  getAccessBlock(): AccessBlock | undefined {
    return this.access.current()
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let session = this.sessions.get(sessionID)
    if (!session) {
      session = {
        sessionID,
        cwd: this.defaultCwd,
        startGeneration: 0,
        openForms: new Set(),
        openPermissions: new Set(),
      }
      this.sessions.set(sessionID, session)
    }
    return session
  }

  /** The conversation as OpenCode stored it (message types, metadata). Rejects when it cannot be read. */
  private readStoredMessages(sessionID: string): Promise<StoredMessages> {
    return this.run(this.ctx.session.context({ sessionID: openCodeSessionID(sessionID) }))
  }

  /**
   * Which user-role messages of a conversation a person wrote (or are background results), by text, as the handoff
   * uses it. When OpenCode's stored conversation cannot be read, none counts: OpenCode's own messages must never be
   * passed off as the person's (R5, R10).
   */
  async conversationFilter(sessionID: string): Promise<(text: string) => boolean> {
    const stored = await this.readStoredMessages(sessionID).catch(() => undefined)
    return conversationOf(stored) ?? (() => false)
  }

  /** The conversation as OpenCode stored it (message types, metadata); undefined when it cannot be read. */
  private async storedConversation(session: BridgeSession): Promise<StoredMessages | undefined> {
    // Once more on failure: a lookup that fails is usually momentary, and failing it refuses the person's message.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.readStoredMessages(session.sessionID)
      } catch (err) {
        if (attempt < 2) continue
        this.diag(session, "could not read the stored conversation", err)
        return undefined
      }
    }
  }

  /**
   * Whether this is a subagent child session (OpenCode sets `parentID` only on those). Looked up once per session,
   * tried twice; undefined when it could not be looked up, which the caller refuses (R10 fails closed).
   * A failed lookup counts as "not a child": it must not lock a person out of their own conversation.
   */
  private async isChildSession(session: BridgeSession): Promise<boolean | undefined> {
    if (session.childSession !== undefined) return session.childSession
    for (let attempt = 1; ; attempt++) {
      try {
        const info = (await this.run(this.ctx.session.get({ sessionID: openCodeSessionID(session.sessionID) }))) as
          | { readonly parentID?: unknown }
          | undefined
        session.childSession = typeof info?.parentID === "string" && info.parentID.length > 0
        return session.childSession
      } catch (err) {
        if (attempt < 2) continue
        this.diag(session, "could not look up whether this is a subagent session", err)
        return undefined
      }
    }
  }

  /** Records the metadata of the latest user message, which R10 uses to tell unattended prompts apart. */
  notePromptMetadata(sessionID: string, metadata: Readonly<Record<string, unknown>> | undefined): void {
    this.getOrCreateSession(sessionID).promptMetadata = metadata
  }

  updateContextSnapshot(
    sessionID: string,
    input: {
      readonly systemText: string
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: unknown }>
    },
  ): void {
    const session = this.getOrCreateSession(sessionID)
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolSignature = toolSetSignature(
      Object.entries(input.tools).map(([name, info]) => [name, info.description ?? "", info.input] as const),
    )
    const prev = session.contextSnapshot
    const unchanged =
      prev !== undefined &&
      prev.systemText === input.systemText &&
      prev.agent === input.agent &&
      prev.toolSignature === toolSignature
    if (unchanged) return
    const { mcpDescriptors, mcpSafeToOriginal } = buildDescriptors(input.tools, false)
    session.contextSnapshot = {
      systemText: input.systemText,
      agent: input.agent,
      toolSignature,
      tools: input.tools,
      mcpDescriptors,
      mcpSafeToOriginal,
      // Computed once here instead of on every turn start: the snapshot is replaced whole whenever it changes.
      relayedSignature: relayedToolsSignature(mcpDescriptors),
    }
  }

  /**
   * OpenCode stored the row of a tool call (`session.tool.input.started`): remembered for agy's live calls, so a
   * permission request for the call shows on that row, and handed to a request already waiting for it.
   */
  noteToolRow(sessionID: string, toolCallId: string, messageID: string): void {
    this.toolRowsReported = true
    const turn = this.sessions.get(sessionID)?.activeTurn
    if (!turn?.liveTools.has(toolCallId)) return
    turn.toolRows.set(toolCallId, messageID)
    const waiters = turn.toolRowWaiters.get(toolCallId)
    turn.toolRowWaiters.delete(toolCallId)
    for (const answer of waiters ?? []) answer(messageID)
  }

  /**
   * The tool row a permission request for agy's call belongs to. Known at once when OpenCode already reported it;
   * otherwise the request waits for that report, not for a timer. Nothing is waited for when it cannot come: before
   * this OpenCode has reported any tool row at all (a host that does not publish the event), or for a call still
   * queued between OpenCode's steps or not shown; a step that ends stops the wait.
   */
  private toolRowOf(sessionID: string, toolCallId: string): Promise<PermissionSource | undefined> {
    const turn = this.sessions.get(sessionID)?.activeTurn
    if (!this.toolRowsReported || !turn?.controller || !turn.liveTools.has(toolCallId))
      return Promise.resolve(undefined)
    const source = (messageID: string | undefined): PermissionSource | undefined =>
      messageID ? { type: "tool", messageID, id: toolCallId } : undefined
    const known = turn.toolRows.get(toolCallId)
    if (known) return Promise.resolve(source(known))
    const asked = Date.now()
    return new Promise((resolve) => {
      const failsafe = setTimeout(() => answer(undefined), TOOL_ROW_FAILSAFE_MS)
      failsafe.unref?.()
      const answer = (messageID: string | undefined) => {
        clearTimeout(failsafe)
        const list = turn.toolRowWaiters.get(toolCallId)
        const rest = list?.filter((waiter) => waiter !== answer)
        if (rest?.length) turn.toolRowWaiters.set(toolCallId, rest)
        else turn.toolRowWaiters.delete(toolCallId)
        const session = this.sessions.get(sessionID)
        if (session)
          this.diag(session, "permission waited for its tool row", undefined, {
            ms: Date.now() - asked,
            found: !!messageID,
          })
        resolve(source(messageID))
      }
      turn.toolRowWaiters.set(toolCallId, [...(turn.toolRowWaiters.get(toolCallId) ?? []), answer])
    })
  }

  noteExecutionStarted(sessionID: string): void {
    this.lifecycle.noteExecutionStarted(sessionID)
  }

  noteExecutionEnded(sessionID: string): void {
    this.lifecycle.noteExecutionEnded(sessionID)
  }

  resetSession(sessionID: string, reason?: string): Promise<void> {
    return this.lifecycle.resetSession(sessionID, reason)
  }

  realignSession(sessionID: string, change: "reverted" | "moved"): Promise<void> {
    return this.lifecycle.realignSession(sessionID, change)
  }

  deleteSession(sessionID: string): Promise<void> {
    return this.lifecycle.deleteSession(sessionID)
  }

  disposeSession(sessionID: string, reason: SessionDisposeReason): Promise<void> {
    if (reason === "deleted") this.titles.forget(sessionID)
    return this.lifecycle.disposeSession(sessionID, reason)
  }

  /** Live `agy` children owned by this manager. Zero after `disposeAll()`. */
  liveProcessCount(): number {
    return this.lifecycle.liveProcessCount()
  }

  softResetForHandoff(sessionID: string): Promise<void> {
    return this.lifecycle.softResetForHandoff(sessionID)
  }

  handleInterrupt(sessionID: string, reason?: string): Promise<void> {
    return this.lifecycle.handleInterrupt(sessionID, reason)
  }

  disposeAll(): Promise<void> {
    this.titles.clear()
    return this.lifecycle.disposeAll()
  }

  /**
   * The title agy generated for this conversation, waiting for it when it has not arrived yet (agy sends it shortly
   * after the first prompt). Undefined when none arrives in time, on abort, or when the conversation is deleted.
   */
  waitForAgyTitle(sessionID: string, options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }) {
    return this.titles.wait(sessionID, options?.timeoutMs, options?.signal)
  }

  /**
   * The provider the conversation itself is set to (OpenCode's session model, which its runner uses first), or
   * undefined when it has none or it could not be read.
   */
  async conversationProvider(sessionID: string): Promise<string | undefined> {
    try {
      const info = (await this.run(this.ctx.session.get({ sessionID: openCodeSessionID(sessionID) }))) as
        | { readonly model?: { readonly providerID?: unknown } }
        | undefined
      const providerID = info?.model?.providerID
      return typeof providerID === "string" && providerID.length > 0 ? providerID : undefined
    } catch {
      return undefined
    }
  }

  private async runStorageGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await this.run(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runStorageSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await this.run(this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId))
    } catch {}
  }

  private async runStorageRemove(sessionID: string): Promise<void> {
    try {
      await this.run(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
  }

  private ensureAcpSession(session: BridgeSession): Promise<EnsuredSession> {
    return this.starter.ensureAcpSession(session)
  }

  noteFork(input: {
    readonly sessionID: string
    readonly parentID: string
    readonly throughLatestMessage: boolean
  }): Promise<boolean> {
    return this.starter.noteFork(input)
  }

  /** Whether an OpenCode session has an agy session (only Antigravity conversations do). */
  hasAgySession(sessionID: string): Promise<boolean> {
    return this.starter.hasAgySession(sessionID)
  }

  /**
   * agy's process ended on its own (a crash, or its exit after an error). A process the bridge stopped on purpose, or
   * one already replaced, is ignored. Otherwise the agy session is forgotten (its stored id stays, so the next turn
   * resumes it) and a running turn ends with the exit reason: the last stderr line, if any.
   */
  private handleProcExit(
    session: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge = false,
  ): void {
    this.procs.untrack(proc)
    if (disposedByBridge || this.disposed || this.procs.isRetired(proc) || (session.proc && session.proc !== proc)) {
      return
    }
    const exitMessage = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`
    // agy's open questions and permission requests went with its process: withdrawn from OpenCode.
    withdrawOpenAsks(session)
    clearAcpIdentity(session)
    session.settlingPrompt = undefined
    session.pendingFreshHandoff = undefined
    const turn = session.activeTurn
    // While OpenCode runs tools for the turn, the exit is kept for its next request instead of being dropped.
    if (turn && !endTurnWithError(turn, agyFailure(new Error(exitMessage)), "ACP process exited")) {
      turn.queued.length = 0
      session.activeTurn = undefined
    }
    if (session.proc === proc) session.proc = undefined
  }

  private handlePermissionRequest(
    session: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    return answerPermissionRequest(this.agyRequestDeps, session, params)
  }

  private handleElicitation(
    session: BridgeSession,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    return answerElicitation(this.agyRequestDeps, session, params)
  }

  /** What answering agy's permission requests and questions needs from the manager. */
  private readonly agyRequestDeps: AgyRequestDeps = {
    assertPermission: (input, signal) =>
      this.run(
        this.ctx.permission.assert({
          ...input,
          sessionID: openCodeSessionID(input.sessionID),
          agent: input.agent as OpenCodeAgentName,
        }),
        { signal },
      ),
    withdrawPermission: async (sessionID, isOurs) => {
      const id = openCodeSessionID(sessionID)
      const ask = (await this.run(this.ctx.permission.list({ sessionID: id }))).find((request) =>
        isOurs(request.metadata),
      )
      if (ask) await this.run(this.ctx.permission.reply({ sessionID: id, requestID: ask.id, decision: "reject" }))
    },
    diag: (session, message, err, meta) => this.diag(session, message, err, meta),
    formDeps: () => this.formDeps(),
    toolSource: (sessionID, toolCallId) => this.toolRowOf(sessionID, toolCallId),
    // What OpenCode's shell tool builds its policy from (`core/src/tool/plugin/shell.ts`): the agent's rules, then the
    // session's. Read only for a command OpenCode's scanner cannot analyze (D22).
    shellRules: async (sessionID, agent) => {
      const [agentInfo, sessionInfo] = await Promise.all([
        this.run(this.ctx.agent.get({ agentID: agent as OpenCodeAgentID })),
        this.run(this.ctx.session.get({ sessionID: openCodeSessionID(sessionID) })),
      ])
      return [...agentInfo.data.permissions, ...(sessionInfo.permissions ?? [])]
    },
    storedToolMetadata: async (sessionID, toolCallId) => {
      for (const message of await this.readStoredMessages(sessionID)) {
        if (message.type !== "assistant") continue
        const tool = message.content.find((part) => part.type === "tool" && part.id === toolCallId)
        if (tool?.type === "tool" && tool.state.status === "completed") return tool.state.metadata
      }
      return undefined
    },
  }

  /** Non-fatal diagnostic; never surfaces as an error and never logs prompt or file contents. */
  private diag(session: BridgeSession, message: string, err?: unknown, meta?: Record<string, unknown>): void {
    const detail = err instanceof Error ? err.message : err === undefined ? undefined : String(err)
    this.log(`opencode-agy-agent: ${message}`, { sessionID: session.sessionID, ...(detail ? { detail } : {}), ...meta })
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const session = this.sessions.get(sessionID)
    const turn = session?.activeTurn
    if (!session || !turn || promptIsOver(turn)) {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }

    const openCodeToolName = session.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName) ?? mcpToolName
    const refusal = antigravitySubagentRefusal(openCodeToolName, args)
    if (refusal) return { content: [{ type: "text", text: refusal }], isError: true }
    return relayToolCall(turn, mcpToolName, openCodeToolName, args, signal)
  }

  private createBoundStream(
    session: BridgeSession,
    turn: Turn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    const bridge = this
    let own: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        own = controller
        turn.controller = controller
        bridge.watchAbort(session, turn, abortSignal, () => own === turn.controller)
        controller.enqueue({ type: "stream-start", warnings: [] })
        onStart(controller)
      },
      cancel() {
        // Only the step's current stream may end the turn; a detached one just goes away.
        if (own !== turn.controller) return
        void bridge.handleInterrupt(session.sessionID, "Stream cancelled")
      },
    })
  }

  /** Ends the turn when OpenCode aborts this step, for as long as that stream is the step's own. */
  private watchAbort(
    session: BridgeSession,
    turn: Turn,
    signal: AbortSignal | undefined,
    current: () => boolean,
  ): void {
    if (!signal) return
    const aborted = () => {
      if (current()) void this.handleInterrupt(session.sessionID, "Aborted")
    }
    if (signal.aborted) {
      aborted()
      return
    }
    signal.addEventListener("abort", aborted, { once: true })
    turn.detachSink = () => signal.removeEventListener("abort", aborted)
  }

  /** ACP `session/update` dispatch (see turn-events.ts). */
  private handleAcpUpdate(session: BridgeSession, update: AcpSessionUpdate): void {
    this.turnEvents.handleAcpUpdate(session, update)
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions) {
        const { stream } = await this.doStream(options)
        return collectStream(stream)
      },
      async doStream(options: LanguageModelV3CallOptions) {
        // A failure while setting the turn up reaches OpenCode as an agy failure it will not retry or re-run; a
        // cancelled request stays a cancellation.
        return bridge.streamTurn(modelID, options).catch((err) => {
          throw options.abortSignal?.aborted ? err : agyFailure(err)
        })
      },
    }
  }

  /**
   * One OpenCode model request. Either it carries OpenCode's results for relayed tool calls of the running turn, and
   * continues that turn, or it is a new prompt, which ends any running turn and starts a new agy turn.
   */
  private async streamTurn(
    modelID: string,
    options: LanguageModelV3CallOptions,
  ): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
    if (this.disposed) return { stream: pluginDisposedStream() }
    const hdrs = options.headers ?? {}
    const sessionID = this.conversationOf(hdrs)
    if (sessionID === undefined) return { stream: createImmediateTextStream(NO_CONVERSATION, "no_conversation") }
    const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
    const session = this.getOrCreateSession(sessionID)

    // R10: only prompts a person sent reach agy. Checked before anything else, so a refused request never starts agy,
    // never asks a question, and never ends the person's own running turn.
    const childSession = await this.isChildSession(session)
    if (childSession === undefined) return { stream: createImmediateTextStream(NOT_CONFIRMED, "not_confirmed") }
    const human = isHumanDriven({ kind: requestKind(hdrs), promptMetadata: session.promptMetadata, childSession })
    if (!human.allowed) {
      this.diag(session, "refused a request that no person sent", undefined, { source: human.source })
      return { stream: createImmediateTextStream(notHumanDrivenMessage(human.source), "not_human_driven") }
    }

    const existingTurn = session.activeTurn
    const continued = existingTurn && this.continueTurnWithToolResults(session, existingTurn, options)
    if (continued) return { stream: continued }

    const stored = await this.storedConversation(session)
    const refusal = this.refuseNewPrompt(session, stored, options)
    if (refusal) return { stream: refusal }

    // A new prompt while a turn is live (the user steered or re-sent): end the stale turn first.
    if (existingTurn) await this.handleInterrupt(sessionID, "Superseded by new prompt")

    const blocked = await this.refuseBlockedOrUnknownModel(session, modelID, options)
    if (blocked) return { stream: blocked }

    // Foreground reservation: protects `s.proc` from idle release while setup awaits. Released once s.activeTurn is
    // installed (which then protects the session) or on early exit.
    session.foregroundCount = (session.foregroundCount ?? 0) + 1
    try {
      return { stream: await this.startTurn(session, modelID, variant, options, stored) }
    } finally {
      session.foregroundCount = Math.max(0, (session.foregroundCount ?? 1) - 1)
    }
  }

  /**
   * The conversation a request belongs to (the `model.request` hook names it). Undefined, and logged, when it names
   * none: such a request is refused, never run in a shared stand-in session that other such requests would also reach.
   */
  private conversationOf(headers: Record<string, string | undefined>): string | undefined {
    const sessionID = headers["x-opencode-session-id"]
    if (typeof sessionID === "string" && sessionID.length > 0) return sessionID
    this.log("opencode-agy-agent: refused a request that names no conversation", {})
    return undefined
  }

  /**
   * R10, for a new prompt: it must be one a person wrote, not a message OpenCode added itself. Checked after tool
   * results are continued, which only hands agy the results of tools it called. When the stored-message lookup fails,
   * OpenCode's restart resume is still recognized by its own wording. Returns the refusal stream, if any.
   */
  private refuseNewPrompt(
    session: BridgeSession,
    stored: StoredMessages | undefined,
    options: LanguageModelV3CallOptions,
  ): ReadableStream<LanguageModelV3StreamPart> | undefined {
    // OpenCode's stored conversation could not be read, so who wrote this cannot be confirmed: refused (R10 fails
    // closed). OpenCode's restart resume is still recognized by its wording, and named as such.
    if (!stored && !isRestartResume(options.prompt)) {
      this.diag(session, "refused a prompt whose sender could not be confirmed")
      return createImmediateTextStream(NOT_CONFIRMED, "not_confirmed")
    }
    const latest = latestPromptOf(stored) ?? (isRestartResume(options.prompt) ? RESTART_RESUME : undefined)
    // OpenCode woke the session for finished background work: no person sent that, so agy gets no turn from it; the
    // result goes along with the person's next message instead.
    if (latest?.background) return createImmediateTextStream(BACKGROUND_RESULT_HELD, "background_result_held")
    const ownPrompt = isPersonsPrompt(latest)
    if (ownPrompt.allowed) return undefined
    this.diag(session, "refused a prompt OpenCode wrote itself", undefined, { source: ownPrompt.source })
    return createImmediateTextStream(notHumanDrivenMessage(ownPrompt.source), "not_human_driven")
  }

  /**
   * Access block: an explicit 403/PERMISSION_DENIED from upstream. It never expires on its own: retrying a denied
   * account on a timer is the automated loop that escalates a block into a suspension. A person who just sent a
   * message is asked, in OpenCode's own form, whether to try once more; only an explicit yes clears it. Then the
   * model must be one the catalogue offers. Returns the refusal stream, if any.
   */
  private async refuseBlockedOrUnknownModel(
    session: BridgeSession,
    modelID: string,
    options: LanguageModelV3CallOptions,
  ): Promise<ReadableStream<LanguageModelV3StreamPart> | undefined> {
    await this.loadPersistedBlock()
    // Whether Google paused the account could not be read: nothing goes to agy until it can be (R8).
    if (this.access.unknown()) return createImmediateTextStream(BLOCK_STATE_UNREADABLE, "access_state_unknown")
    const accessBlock = this.access.current()
    if (accessBlock && !(await this.confirmRetryAfterBlock(session, accessBlock, options.abortSignal))) {
      return accessBlockedStream(accessBlock)
    }
    // Past its TTL the catalogue refreshes in the background; this turn does not wait for it.
    if (this.catalogStore.refreshDue()) void this.refreshModelsInBackground()
    const unknownModel = await this.catalogStore.checkOffered(modelID)
    return unknownModel ? createImmediateTextStream(unknownModel, "unknown_model") : undefined
  }

  /**
   * Says before agy does anything, once per service process, when agy's Tool Permission (read once at startup) is not
   * `strict`. Saying it here also stands in for the after-the-fact notice, so nobody is told twice. Says nothing when
   * the setting could not be read.
   */
  private noteToolPermissionUpFront(turn: Turn): void {
    const value = toolPermissionCheck?.value
    if (toolPermissionNoticeShown || value === undefined || value === "strict") return
    toolPermissionNoticeShown = true
    this.unaskedNoticeShown = true
    emitTextBlock(turn, `${toolPermissionNotice(value)}\n\n`, true)
  }

  /**
   * agy changed a file or ran a command without asking: its own Tool Permission setting approved it, so OpenCode's
   * permissions were never consulted. Said once per plugin process, at the end of the turn, so it is noticed but not
   * repeated. The plugin cannot change agy's settings over ACP; the person can.
   */
  private noteUnaskedAction(session: BridgeSession, turn: Turn): void {
    if (this.unaskedNoticeShown) return
    this.unaskedNoticeShown = true
    turn.needsNotice = true
    this.diag(session, "agy ran a command or edit without asking OpenCode (agy Tool Permission is not strict)")
  }

  /**
   * Logs each ACP update kind the first time agy sends it, by name only. This is how anyone can check from OpenCode's
   * log, during normal use and at no extra cost, which kinds agy actually sends (for example whether
   * `agent_thought_chunk` ever arrives).
   */
  private noteUpdateKind(kind: string): void {
    if (typeof kind !== "string" || this.seenUpdateKinds.has(kind)) return
    this.seenUpdateKinds.add(kind)
    this.log("opencode-agy-agent: first ACP update of this kind", { kind })
  }

  /** Asks whether to try again after a refusal and clears the block only on an explicit yes. */
  private async confirmRetryAfterBlock(
    session: BridgeSession,
    block: AccessBlock,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const deps = this.formDeps()
    if (!deps) return false
    const retry = await askToRetryAfterBlock(deps, session.sessionID, block, signal)
    if (retry) await this.access.clear("user-retry")
    return retry
  }

  /** OpenCode's session form API (2.4.5+). Undefined when the host lacks it. */
  private formDeps(): FormDeps | undefined {
    return formDepsFrom(this.ctx.session, this.run, this.ctx.event)
  }

  /**
   * Feeds OpenCode's results for relayed tool calls back into the waiting MCP calls, on a new stream for the same
   * turn. Returns undefined when the request is not such a continuation.
   */
  private continueTurnWithToolResults(
    session: BridgeSession,
    turn: Turn,
    options: LanguageModelV3CallOptions,
  ): ReadableStream<LanguageModelV3StreamPart> | undefined {
    if (turn.endedWith) return this.answerEndedTurn(session, turn, options)
    if (turn.sentCallIds.size === 0) return undefined
    const matchedResults = extractToolResultsFromPrompt(options.prompt, turn.sentCallIds)
    if (matchedResults.size === 0) return undefined
    return this.createBoundStream(session, turn, options.abortSignal, (controller) => {
      for (let part = turn.queued.shift(); part !== undefined; part = turn.queued.shift()) {
        controller.enqueue(part)
      }
      answerDispatchedCalls(turn, matchedResults)

      // Messages the person sent while agy worked arrive here, with the tool results (OpenCode's steer delivery).
      const steered = messagesAfterToolResults(options.prompt)
      if (steered.length > 0 && (turn.state.phase === "running" || turn.state.phase === "settled")) {
        turn.steering = true
        void this.steer(session, turn, steered)
        return
      }
      this.carryOnAfterToolResults(session, turn)
    })
  }

  /**
   * The turn ended with an error while OpenCode ran its tools (`endTurnWithError`). OpenCode's request carrying those
   * results gets the error, and the turn is over; nothing is sent to agy. Any other request is not this turn's.
   */
  private answerEndedTurn(
    session: BridgeSession,
    turn: Turn,
    options: LanguageModelV3CallOptions,
  ): ReadableStream<LanguageModelV3StreamPart> | undefined {
    const held = turn.heldCallIds
    if (!held || extractToolResultsFromPrompt(options.prompt, held).size === 0) return undefined
    if (session.activeTurn === turn) session.activeTurn = undefined
    const parts = turn.queued.splice(0)
    return new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        for (const part of parts) controller.enqueue(part)
        controller.close()
      },
    })
  }

  /** After relayed tool results: end the turn if agy is done, else send calls still waiting to OpenCode. */
  private carryOnAfterToolResults(session: BridgeSession, turn: Turn): void {
    if (turn.state.phase === "failed") {
      finishControllerWithError(turn, turn.state.error)
      session.activeTurn = undefined
    } else if (promptIsOver(turn)) {
      this.turnEvents.finalizeTurnStop(session, turn)
    } else if (turn.awaitingOpenCode.size > 0) {
      flushWhenAllArrived(turn)
    }
  }

  /**
   * Steering: sends the messages the person steered in to agy's running turn as another `session/prompt`, which agy
   * folds into the turn (F19). Only messages OpenCode stored as the person's own, passing R10, are sent: OpenCode's
   * own messages delivered at the same boundary (discovered instructions) never are. If that cannot be confirmed,
   * nothing is sent and the turn says so.
   */
  private async steer(session: BridgeSession, turn: Turn, steered: LanguageModelV3Prompt[number][]): Promise<void> {
    const persons = await this.personsMessages(session, steered)
    turn.steering = false
    if (session.activeTurn !== turn) return
    const proc = session.proc
    const acpSessionId = session.acpSessionId
    if (
      persons.messages.length > 0 &&
      proc &&
      !proc.isClosed &&
      acpSessionId &&
      advancePrompt(turn, { type: "steer" })
    ) {
      const blocks = steerBlocks(persons.messages)
      this.diag(session, "steered a message into agy's running turn", undefined, { messages: persons.messages.length })
      const prompt = proc.acceptsImages === false ? withoutImages(blocks) : blocks
      this.sendPrompt(session, turn, proc, acpSessionId, prompt, session.lastModelId ?? "")
      // Calls agy made that are still waiting go out now: agy may be waiting on them before it takes the steer in.
      if (turn.awaitingOpenCode.size > 0) flushWhenAllArrived(turn)
      return
    }
    if (!persons.lookedUp) emitTextBlock(turn, `\n\n${STEER_UNCONFIRMED_NOTE}`, true)
    this.carryOnAfterToolResults(session, turn)
  }

  /**
   * The steered messages that may join agy's turn: the latest stored `user` or `synthetic` message with the same text is
   * the person's own `user` message passing R10 (no automation, no event watch), or OpenCode's result of background work
   * agy started (`isBackgroundResult`), which is part of the person's running turn. `lookedUp` is false when the stored
   * conversation could not be read; then nothing counts as confirmed.
   */
  private async personsMessages(
    session: BridgeSession,
    steered: readonly LanguageModelV3Prompt[number][],
  ): Promise<{ readonly messages: LanguageModelV3Prompt[number][]; readonly lookedUp: boolean }> {
    try {
      const stored = await this.readStoredMessages(session.sessionID)
      const messages = steered.filter((message) => {
        const text = messageTextOf(message)
        const match = stored.findLast((m) => (m.type === "user" || m.type === "synthetic") && m.text.trim() === text)
        if (match?.type === "synthetic") return isBackgroundResult(match)
        return (
          match?.type === "user" &&
          isHumanDriven({ kind: "primary", promptMetadata: match.metadata, childSession: false }).allowed
        )
      })
      return { messages, lookedUp: true }
    } catch (err) {
      this.diag(session, "could not confirm who wrote a steered message; not sent", err)
      return { messages: [], lookedUp: false }
    }
  }

  /** Sets up agy for a new turn (session, model, mode, prompt) and dispatches it. */
  private async startTurn(
    session: BridgeSession,
    modelID: string,
    variant: string | undefined,
    options: LanguageModelV3CallOptions,
    stored: StoredMessages | undefined,
  ): Promise<ReadableStream<LanguageModelV3StreamPart>> {
    await this.awaitSettlingPrompt(session)
    // The settling prompt may have hit an access-level failure while we waited.
    const postSettleBlock = this.access.current()
    if (postSettleBlock) return accessBlockedStream(postSettleBlock)

    // Back from turns on another provider's model: agy keeps its session and is caught up on what it missed.
    const missedTurns = hasUnseenNonAcpAssistantHistory(options.prompt)

    let ensured: EnsuredSession
    try {
      ensured = await this.ensureAcpSession(session)
    } catch (err) {
      return startFailureStream(err, this.disposed)
    }
    const { proc, acpSessionId, freshSession } = await this.configureSession(session, ensured, modelID, variant)

    // A fresh agy session owns no history: hand prior turns over as plain text. Brand-new conversations (a single
    // user turn) and resumed sessions get only the latest prompt.
    const nonSystemTurnCount = withoutSystem(options.prompt).length
    const hadFreshStart = freshSession || session.pendingFreshHandoff === true
    // Already cancelled: do not spend a turn of quota on a request nobody is waiting for.
    options.abortSignal?.throwIfAborted()
    // A fresh session has none of the conversation: the whole history. A kept one that missed turns on another
    // provider's model: only those. Otherwise only the latest message (and background results waiting for it).
    const history = { maxChars: 16_000, isConversation: conversationOf(stored) }
    if (hadFreshStart && nonSystemTurnCount > 1) this.diag(session, "handed the conversation to a fresh agy session")
    else if (missedTurns) this.diag(session, "caught agy's kept session up on turns from another model")
    const builtBlocks =
      hadFreshStart && nonSystemTurnCount > 1
        ? buildTextOnlyHandoffPromptBlocks(options.prompt, history)
        : missedTurns
          ? buildCatchUpPromptBlocks(options.prompt, history)
          : [
              ...backgroundResultsBefore(options.prompt, (text) => backgroundTextsOf(stored).has(text)),
              ...buildThinAcpPromptBlocks(options.prompt),
            ]
    // ACP allows image blocks only when agy advertised them (agy 1.5.25 does).
    const promptBlocks = proc.acceptsImages === false ? withoutImages(builtBlocks) : builtBlocks

    session.lastActivityAt = Date.now()
    // Fallback for idle release should OpenCode's execution events not arrive; when they do, `started` has already
    // marked the session busy and its end re-arms the timer.
    this.lifecycle.armIdleRelease(session)
    const turn = newTurn()
    session.lastContextUsed = undefined
    session.activeTurn = turn

    return this.createBoundStream(session, turn, options.abortSignal, () => {
      // Cancelled between setup and dispatch: send nothing and keep the handoff armed.
      if (options.abortSignal?.aborted) return
      this.noteToolPermissionUpFront(turn)
      session.pendingFreshHandoff = undefined
      advancePrompt(turn, { type: "dispatch" })
      this.sendPrompt(session, turn, proc, acpSessionId, promptBlocks, modelID)
    })
  }

  /**
   * A quota-cancelled prompt resolves asynchronously server-side; don't fire a new prompt on the same live process
   * until it has settled. `s.settlingPrompt` stays installed as the shared barrier until the cancelled prompt settles
   * or the wedged process is replaced, so concurrent follow-ups join it instead of racing past. The wait is bounded:
   * a wedged process is torn down, and only if it is still the session's current owner.
   */
  private async awaitSettlingPrompt(session: BridgeSession): Promise<void> {
    const settling = session.settlingPrompt
    const settlingProc = session.proc
    const settlingGeneration = session.startGeneration
    if (!settling || (await settlesInTime(settling))) return
    if (
      settlingProc &&
      !settlingProc.isClosed &&
      session.proc === settlingProc &&
      session.startGeneration === settlingGeneration &&
      session.settlingPrompt === settling
    ) {
      this.procs.retire(settlingProc)
      session.proc = undefined
      session.acpSessionId = undefined
      // Drop cached model/mode targets so the replacement is configured instead of inheriting the wedged state.
      session.lastModelId = undefined
      session.lastModeApplied = undefined
      // Await the removal so the replacement never resumes the wedged id, even if storage is slow.
      await this.runStorageRemove(session.sessionID)
      try {
        await settlingProc.dispose()
      } catch {}
      if (session.settlingPrompt === settling) session.settlingPrompt = undefined
    }
  }

  /**
   * Applies the model, thinking level and agy mode for this turn. A reset that lands meanwhile (it disposes the
   * process) is detected before anything is prompted, and setup is retried once on the current session.
   */
  private async configureSession(
    session: BridgeSession,
    ensured: EnsuredSession,
    modelID: string,
    variant: string | undefined,
  ): Promise<EnsuredSession> {
    let { proc, acpSessionId, freshSession } = ensured
    // A fresh session owns no history until its first prompt is dispatched. Arm the handoff now; it is cleared only
    // once the prompt really goes out, so a cancel during setup cannot leave a fresh, empty session behind.
    if (freshSession) session.pendingFreshHandoff = true
    let ensuredGeneration = session.startGeneration

    const target = resolveAcpModelTarget(this.catalogStore.models(), modelID, variant)

    // Only a generation bump or a different installed process/id means a reset raced us. Empty slots (test stubs of
    // ensureAcpSession that install nothing) are not stale.
    const isStaleInstall = (): boolean =>
      session.startGeneration !== ensuredGeneration ||
      (session.proc !== undefined && session.proc !== proc) ||
      (session.acpSessionId !== undefined && session.acpSessionId !== acpSessionId)
    // Model and mode are applied, then the install is checked once more: a reset during either (the mode change can
    // take seconds) means the session is set up again before anything is prompted. Bounded, so resets that keep
    // landing end in a clear message instead of a loop.
    for (let attempt = 1; ; attempt++) {
      await this.applyModelTarget(session, proc, acpSessionId, target)
      await this.applyAgentMode(session, proc, acpSessionId)
      if (!isStaleInstall()) return { proc, acpSessionId, freshSession }
      if (attempt === 3) throw new Error(RESET_DURING_SETUP)
      const retry = await this.ensureAcpSession(session)
      proc = retry.proc
      acpSessionId = retry.acpSessionId
      freshSession = freshSession || retry.freshSession
      if (retry.freshSession) session.pendingFreshHandoff = true
      ensuredGeneration = session.startGeneration
    }
  }

  /**
   * `session/set_model` takes the combined id (`gemini-4-neon-high`). When agy does not accept it, fall back to
   * `set_config_option`, whose returned snapshot keeps the catalogue in step with what agy now accepts.
   */
  private async applyModelTarget(
    session: BridgeSession,
    proc: AcpProcess,
    acpSessionId: string,
    target: ReturnType<typeof resolveAcpModelTarget>,
  ): Promise<void> {
    if (session.lastModelId === target.acpModelId) return
    let snapshot: readonly AcpConfigOption[] | undefined
    try {
      await proc.setModel(acpSessionId, target.acpModelId)
    } catch {
      const modelRes = await proc.setConfigOption(acpSessionId, "model", target.baseModelId).catch(() => undefined)
      snapshot = modelRes?.configOptions ?? snapshot
      if (target.thoughtLevel) {
        const levelRes = await proc
          .setConfigOption(acpSessionId, "thought_level", target.thoughtLevel)
          .catch(() => undefined)
        snapshot = levelRes?.configOptions ?? snapshot
      }
    }
    session.lastModelId = target.acpModelId
    if (Array.isArray(snapshot) && snapshot.length > 0) {
      this.turnEvents.applyConfigOptionSnapshot(session, snapshot)
    }
  }

  /**
   * agy runs in `default` (every edit or command is asked about and decided by OpenCode's rules), or in `plan` when
   * OpenCode's plan agent drives the turn. A refused switch into plan stops the turn: continuing would run it with
   * more freedom than the user chose.
   */
  private async applyAgentMode(session: BridgeSession, proc: AcpProcess, acpSessionId: string): Promise<void> {
    const wantedMode = modeForAgent(session.contextSnapshot?.agent)
    if (session.lastModeApplied === wantedMode) return
    try {
      const modeRes = await proc.setConfigOption(acpSessionId, "mode", wantedMode)
      session.lastModeApplied = wantedMode
      if (Array.isArray(modeRes?.configOptions) && modeRes.configOptions.length > 0) {
        this.turnEvents.applyConfigOptionSnapshot(session, modeRes.configOptions)
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      if (wantedMode === "plan") {
        session.lastModeApplied = undefined
        throw new Error(`Antigravity refused to switch to plan mode: ${reason}`)
      }
      // Leaving plan is the safe direction: a fresh agy session already starts in default, and a session stuck in
      // plan only does less. Do not fail every turn on an agy that lacks the option.
      session.lastModeApplied = wantedMode
      this.diag(session, "agy did not accept mode default; continuing", err)
    }
  }

  /** Sends the prompt and wires its outcome into the turn. */
  private sendPrompt(
    session: BridgeSession,
    turn: Turn,
    proc: AcpProcess,
    acpSessionId: string,
    promptBlocks: Parameters<AcpProcess["prompt"]>[1],
    modelID: string,
  ): void {
    const pending = proc.prompt(acpSessionId, promptBlocks)
    // After a steer, agy answers the earlier prompt early (F19): only the latest prompt's answer ends the turn.
    const seq = ++turn.promptCount
    const latest = () => seq === turn.promptCount
    // Tracked so a follow-up turn waits for a cancelled prompt to settle server-side before sending a new one on the
    // same live process. Never rejects; clears itself on settle.
    const settle = () => {
      if (session.settlingPrompt === tracked) session.settlingPrompt = undefined
    }
    const tracked: Promise<void> = pending.then(settle, settle)
    session.settlingPrompt = tracked
    pending
      .then((res) => {
        if (latest()) this.onPromptDone(session, turn, res)
      })
      .catch((err) => {
        if (latest()) this.onPromptFailed(session, turn, err, proc, acpSessionId, modelID)
      })
  }

  private onPromptDone(session: BridgeSession, turn: Turn, res: AcpPromptResult): void {
    if (this.disposed || !advancePrompt(turn, { type: "result", result: res })) return
    // Relayed calls that never reached OpenCode can no longer be answered.
    for (const [id, call] of turn.awaitingOpenCode) {
      if (call.emittedToOpenCode || call.userQuestion) continue
      turn.awaitingOpenCode.delete(id)
      try {
        call.abortCleanup?.()
      } catch {}
      call.abortCleanup = undefined
      if (!call.resolved) {
        call.resolved = true
        call.resolve({
          content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
          isError: true,
        })
      }
    }
    // A relayed call still mid-roundtrip finishes the turn when its result arrives; a steer being sent, after it.
    if (turn.sentCallIds.size === 0 && turn.controller && !turn.steering) {
      this.turnEvents.finalizeTurnStop(session, turn)
    }
  }

  private onPromptFailed(
    session: BridgeSession,
    turn: Turn,
    err: unknown,
    proc: AcpProcess,
    acpSessionId: string,
    modelID: string,
  ): void {
    if (this.disposed) return
    const error = agyFailure(err)
    const refused = API_ERROR_ABORT_PATTERN.test(error.message)
    if (!advancePrompt(turn, refused ? { type: "refused" } : { type: "error", error })) return

    if (refused) {
      if (isAccessDeniedError(error.message)) {
        this.turnEvents.stopOnAccessDenied(session, turn, error.message, error.message, proc, undefined)
      } else {
        this.turnEvents.stopOnQuota(session, turn, error.message, session.lastModelId ?? modelID, proc, acpSessionId)
      }
      return
    }

    if (endTurnWithError(turn, error, error.message)) return
    if (session.activeTurn === turn) session.activeTurn = undefined
  }
}

/** What the person sees when agy could not be started; anything unexpected is rethrown. */
function startFailureStream(err: unknown, disposed: boolean): ReadableStream<LanguageModelV3StreamPart> {
  if (err instanceof PluginDisposedError || disposed) return pluginDisposedStream()
  if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
    return createImmediateTextStream(err instanceof Error ? err.message : String(err), "agy_unavailable")
  }
  if (isSignedOutError(err)) return errorStream(antigravityError(401, SIGNED_OUT_MESSAGE))
  throw err
}
