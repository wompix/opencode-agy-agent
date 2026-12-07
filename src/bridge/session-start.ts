// Purpose: starts an OpenCode conversation's agy session: spawns or reuses the agy process, resumes, forks or creates
// the agy session, and refreshes it when OpenCode's tool set changes.
// Never: lets two callers start the same session (there is one spawner per session, under `startLock`), or installs a
// process or session a reset has superseded.
// Invariants: every await in a start is followed by a stale/disposed re-check before any further side effect.
import path from "node:path"
import type { Plugin } from "@opencode/plugin/effect"
import type { Effect } from "effect"
import type { AcpProcess, AcpProcessOptions } from "../acp/process.js"
import type {
  AcpElicitationRequestParams,
  AcpElicitationResponse,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
  AcpSessionResult,
  AcpSessionUpdate,
} from "../acp/protocol.js"
import type { McpRelayServer } from "../mcp-relay.js"
import type { ModelCatalogStore } from "./catalog-store.js"
import type { ProcessPool } from "./process-pool.js"
import { type BridgeSession, clearAcpIdentity, type EnsuredSession, liveSession } from "./session.js"
import { acpToolsSignatureFor } from "./tools.js"

export class PluginDisposedError extends Error {
  constructor() {
    super("agy plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent reset (either one bumps `startGeneration`). The stale proc is
 * disposed without being installed, and the start is retried.
 */
export class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a reset; retrying")
    this.name = "StaleAcpStartError"
  }
}

/** OpenCode's branded session id. Ids reach the plugin as plain strings (request headers, events), hence the cast. */
type OpenCodeSessionID = Parameters<Plugin.Context["session"]["update"]>[0]["sessionID"]
export const openCodeSessionID = (id: string): OpenCodeSessionID => id as OpenCodeSessionID

/**
 * The single Code Mode MCP server agy gets: OpenCode's tools through the loopback relay, with this session's own
 * token, which the relay accepts for this session's path only.
 */
function relayServersFor(relay: McpRelayServer, sessionID: string, relayUrl: string) {
  return [{ type: "http" as const, name: "oc", url: relayUrl, headers: relay.authHeaders(sessionID) }]
}
type RelayServers = ReturnType<typeof relayServersFor>

/** What a spawned agy process reports back; the bridge decides what each event means for its session. */
interface ProcHandlers {
  onUpdate(session: BridgeSession, update: AcpSessionUpdate): void
  onPermissionRequest(session: BridgeSession, params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome>
  onElicitation(session: BridgeSession, params: AcpElicitationRequestParams): Promise<AcpElicitationResponse>
  onExit(
    session: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge: boolean,
  ): void
}

export interface SessionStartDeps {
  readonly ctx: Plugin.Context
  readonly run: <A, E>(effect: Effect.Effect<A, E>, options?: { readonly signal?: AbortSignal }) => Promise<A>
  readonly mcpRelay: McpRelayServer
  readonly procs: ProcessPool
  readonly catalogStore: ModelCatalogStore
  readonly sessions: ReadonlyMap<string, BridgeSession>
  /** The persisted agy session id per OpenCode session. */
  readonly storage: {
    readonly get: (sessionID: string) => Promise<string | undefined>
    readonly set: (sessionID: string, acpSessionId: string) => Promise<void>
  }
  readonly handlers: ProcHandlers
  readonly isDisposed: () => boolean
  readonly createProc: (options: AcpProcessOptions) => AcpProcess
  readonly makeRoomForProc: () => Promise<void> | undefined
  readonly diag: (session: BridgeSession, message: string, err?: unknown) => void
}

export class SessionStarter {
  /** OpenCode forks whose child should fork agy's session on its first turn (see noteFork). */
  private readonly pendingForks = new Map<
    string,
    { readonly parentID: string; readonly parentAgyId: string; readonly parentActivityAtFork: number | undefined }
  >()

  constructor(private readonly deps: SessionStartDeps) {}

  /**
   * Returns the session's live agy process and session id, starting them when needed. Concurrent callers join the
   * one in-flight start instead of fanning out, so there is only ever one spawner per session.
   */
  async ensureAcpSession(session: BridgeSession): Promise<EnsuredSession> {
    if (this.deps.isDisposed()) throw new PluginDisposedError()
    // Every waiter that survives a superseded lock re-reads state. Each `continue` follows a settled await, so the
    // loop always ends (a return, or a single spawner breaking out).
    for (;;) {
      if (this.deps.isDisposed()) throw new PluginDisposedError()
      const pending = this.pendingStartOrReset(session)
      if (pending) {
        await pending
        continue
      }
      const live = liveSession(session)
      if (!live) break
      if (session.acpToolsSignature === undefined || session.acpToolsSignature === acpToolsSignatureFor(session))
        return live
      const refreshed = await this.refreshSessionTools(session, live.proc, live.acpSessionId)
      if (refreshed) return refreshed
      // Failed or superseded by a reset: re-read the session from the top (locks first).
    }
    if (this.deps.isDisposed()) throw new PluginDisposedError()
    return this.startAgySession(session)
  }

  /**
   * The wait for a reset or a start already in flight, or undefined when none is pending. Deliberately not `async`:
   * the caller must go from "nothing pending" straight to taking `startLock` without yielding, or two callers could
   * both see no lock and spawn.
   */
  private pendingStartOrReset(session: BridgeSession): Promise<void> | undefined {
    // A reset in progress tears down process and storage: wait for it before reading storage or spawning.
    if (session.resetLock) return session.resetLock.catch(() => {})
    if (session.startLock) {
      return session.startLock.catch((err) => {
        if (!(err instanceof StaleAcpStartError)) throw err
      })
    }
    return undefined
  }

  /**
   * agy fetches the MCP `tools/list` once per session and caches it. When OpenCode's tool set changed since (a
   * mid-session tool or agent change), open a new agy session on the SAME process with the current tools; the text
   * handoff restores history. Returns undefined when that fails or a reset supersedes it, so the caller re-reads the
   * session.
   *
   * Runs under `startLock` like a start (docs/ARCHITECTURE.md, "Session start and reset"): concurrent requests wait
   * and reuse the refreshed session instead of opening another, resets wait for it, and the idle reaper leaves the
   * process alone. After every await it re-checks `startGeneration`; once a reset has begun it installs and stores
   * nothing, and closes the agy session it opened.
   */
  private async refreshSessionTools(
    session: BridgeSession,
    proc: AcpProcess,
    staleId: string,
  ): Promise<EnsuredSession | undefined> {
    const generation = session.startGeneration
    const superseded = () => session.startGeneration !== generation || this.deps.isDisposed()
    let releaseLock: () => void = () => {}
    const lock = new Promise<void>((r) => {
      releaseLock = r
    })
    session.startLock = lock
    try {
      return await this.openRefreshedSession(session, proc, staleId, superseded)
    } finally {
      if (session.startLock === lock) session.startLock = undefined
      releaseLock()
    }
  }

  private async openRefreshedSession(
    session: BridgeSession,
    proc: AcpProcess,
    staleId: string,
    superseded: () => boolean,
  ): Promise<EnsuredSession | undefined> {
    try {
      await this.deps.mcpRelay.start()
    } catch {}
    if (superseded()) return undefined
    let relayUrl = ""
    try {
      relayUrl = this.deps.mcpRelay.urlForSession(session.sessionID)
    } catch {}
    try {
      if (!proc.isClosed && staleId) {
        await proc.closeSession(staleId).catch(() => {})
      }
      if (superseded()) return undefined
      const additionalDirectories = await this.workspaceRoots(session, proc)
      if (superseded()) return undefined
      const res = await proc.newSession({
        cwd: session.cwd,
        mcpServers: relayServersFor(this.deps.mcpRelay, session.sessionID, relayUrl),
        additionalDirectories,
      })
      if (!res?.sessionId) throw new Error("empty sessionId from refreshed ACP session")
      if (superseded()) {
        await proc.closeSession(String(res.sessionId)).catch(() => {})
        return undefined
      }
      session.acpSessionId = String(res.sessionId)
      session.acpToolsSignature = acpToolsSignatureFor(session)
      session.lastModelId = undefined
      session.lastModeApplied = undefined
      await this.deps.storage.set(session.sessionID, session.acpSessionId)
      return { proc, acpSessionId: session.acpSessionId, freshSession: true }
    } catch {
      // A reset owns the session's state once it has begun; only a refresh that simply failed clears it.
      if (!superseded()) clearAcpIdentity(session)
      return undefined
    }
  }

  /**
   * Starts (or, after a soft handoff reset, reuses) the agy process and resumes the persisted agy session, or creates
   * one. A reset landing mid-start invalidates it: the stale process is disposed without being installed and the
   * start is retried once.
   */
  private async startAgySession(session: BridgeSession): Promise<EnsuredSession> {
    const startGeneration = session.startGeneration
    // Re-checked after every await: an invalidation must abort before further side effects, not just before install.
    const throwIfStale = () => {
      if (session.startGeneration !== startGeneration) throw new StaleAcpStartError()
    }
    const throwIfDisposed = () => {
      if (this.deps.isDisposed()) throw new PluginDisposedError()
    }
    let freshSession = false
    // Boxed so the adoption survives analysis: assignments inside the closure are invisible to outer narrowing.
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
    const startPromise = (async () => {
      await this.resolveSessionCwd(session)
      throwIfDisposed()
      await this.deps.mcpRelay.start()
      throwIfDisposed()
      const relayUrl = this.deps.mcpRelay.urlForSession(session.sessionID)
      throwIfDisposed()
      throwIfStale()

      const exit = { byBridge: false }
      const { proc, reused, makingRoom } = this.spawnOrReuseProc(session, exit)
      this.deps.procs.track(proc)

      try {
        await makingRoom
        if (!reused) {
          await this.initializeAndAuthenticateProc(proc)
        }
        throwIfDisposed()
        // initialize/authenticate can wait a long time: re-check before touching storage or the agy session.
        throwIfStale()
        const opened = await this.resumeOrCreateSession(
          session,
          proc,
          relayServersFor(this.deps.mcpRelay, session.sessionID, relayUrl),
          throwIfStale,
        )
        freshSession = opened.fresh
        const res = opened.res

        throwIfDisposed()
        throwIfStale()
        if (session.proc && !session.proc.isClosed && session.acpSessionId) {
          // Lost a concurrent-start race after the entry check (defense in depth; the join loop normally prevents
          // this): dispose our process and adopt the winner instead of orphaning it.
          exit.byBridge = true
          this.deps.procs.untrack(proc)
          await proc.dispose()
          adoption.winner = { proc: session.proc, acpSessionId: session.acpSessionId }
          return
        }
        session.proc = proc
        session.acpSessionId = String(res.sessionId)
        session.acpToolsSignature = acpToolsSignatureFor(session)
        // A new process starts the session on agy's default model and mode, resumed or not (F30): set them again.
        session.lastModelId = undefined
        session.lastModeApplied = undefined
        await this.deps.storage.set(session.sessionID, session.acpSessionId)

        this.deps.catalogStore.captureTier(res)
        this.deps.catalogStore.adoptLive(res)
        throwIfDisposed()
      } catch (err) {
        exit.byBridge = true
        this.deps.procs.retire(proc)
        if (session.proc === proc) {
          session.proc = undefined
          clearAcpIdentity(session)
        }
        await proc.dispose()
        throw err
      }
    })()

    session.startLock = startPromise.finally(() => {
      session.startLock = undefined
    })
    try {
      await session.startLock
    } catch (err) {
      // Superseded mid-flight by a reset: the stale process was disposed without being installed. Retry (each retry
      // needs a fresh invalidation, so no loop).
      if (err instanceof StaleAcpStartError && !this.deps.isDisposed()) {
        return this.ensureAcpSession(session)
      }
      throw err
    }
    const winner = adoption.winner
    if (winner) {
      throwIfDisposed()
      return { proc: winner.proc, acpSessionId: winner.acpSessionId, freshSession: false }
    }
    if (this.deps.isDisposed() || !session.proc || !session.acpSessionId) {
      throw new PluginDisposedError()
    }
    return { proc: session.proc, acpSessionId: session.acpSessionId, freshSession }
  }

  /** Runs agy in the OpenCode session's own directory when OpenCode reports one. */
  private async resolveSessionCwd(session: BridgeSession): Promise<void> {
    try {
      const info = (await this.deps.run(
        this.deps.ctx.session.get({ sessionID: openCodeSessionID(session.sessionID) }),
      )) as { readonly location?: { readonly directory?: unknown }; readonly directory?: unknown } | undefined
      const dir = info?.location?.directory ?? info?.directory
      if (typeof dir === "string" && dir.length > 0) {
        session.cwd = dir
      }
    } catch {}
  }

  /**
   * Reuses the session's live process when it survived a soft handoff reset (MCP servers attach per session/new, so
   * no respawn is needed). Otherwise makes room under the process limit and spawns a fresh one.
   */
  private spawnOrReuseProc(
    session: BridgeSession,
    exit: { byBridge: boolean },
  ): { proc: AcpProcess; reused: boolean; makingRoom: Promise<void> | undefined } {
    if (session.proc && !session.proc.isClosed) return { proc: session.proc, reused: true, makingRoom: undefined }
    const makingRoom = this.deps.makeRoomForProc()
    let proc: AcpProcess
    proc = this.deps.createProc({
      cwd: session.cwd,
      onUpdate: (_sid, update) => this.deps.handlers.onUpdate(session, update),
      onPermissionRequest: (params) => this.deps.handlers.onPermissionRequest(session, params),
      onElicitation: (params) => this.deps.handlers.onElicitation(session, params),
      onExit: (code, signal, tail) => {
        this.deps.handlers.onExit(session, proc, code, signal, tail, exit.byBridge)
      },
    })
    return { proc, reused: false, makingRoom }
  }

  /**
   * ACP `initialize` then `authenticate` with a method id only (agy's own login: gemini-api-key when GEMINI_API_KEY is
   * set, else the OPENCODE_AGY_AUTH_METHOD override, else oauth-personal). The plugin never sees a token.
   * "Already authenticated" answers are fine.
   */
  private async initializeAndAuthenticateProc(proc: AcpProcess): Promise<void> {
    await proc.initialize()
    if (this.deps.isDisposed()) throw new PluginDisposedError()
    try {
      await proc.authenticate()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!/already (authenticated|logged in|signed in)/i.test(message)) throw err
    }
  }

  /** Resumes the persisted agy session for this conversation, or starts a new one when there is none or it is gone. */
  private async resumeOrCreateSession(
    session: BridgeSession,
    proc: AcpProcess,
    mcpServers: RelayServers,
    throwIfStale: () => void,
  ): Promise<{ res: AcpSessionResult; fresh: boolean }> {
    const storedId = session.acpSessionId ?? (await this.deps.storage.get(session.sessionID))
    throwIfStale()
    if (this.deps.isDisposed()) throw new PluginDisposedError()
    const additionalDirectories = await this.workspaceRoots(session, proc)
    throwIfStale()
    let res: AcpSessionResult | undefined
    if (storedId) {
      try {
        res = await proc.resumeSession({ sessionId: storedId, cwd: session.cwd, mcpServers, additionalDirectories })
      } catch {
        res = undefined
      }
      throwIfStale()
    }
    if (this.deps.isDisposed()) throw new PluginDisposedError()
    if (res?.sessionId) return { res, fresh: false }
    if (!storedId) {
      const forked = await this.forkFromParent(session, proc, mcpServers, additionalDirectories)
      throwIfStale()
      if (forked) return { res: forked, fresh: false }
    }
    return { res: await proc.newSession({ cwd: session.cwd, mcpServers, additionalDirectories }), fresh: true }
  }

  /**
   * OpenCode's references for this session's directory (extra folders, local or cloned) become agy's extra workspace
   * roots, so agy can work with the same material the user attached in OpenCode. Empty when agy does not advertise
   * `additionalDirectories` or OpenCode reports none.
   */
  private async workspaceRoots(session: BridgeSession, proc: AcpProcess): Promise<readonly string[]> {
    if (!proc.supportsAdditionalDirectories) return []
    try {
      const out = await this.deps.run(this.deps.ctx.reference.list({ location: { directory: session.cwd } }))
      const roots = new Set<string>()
      for (const ref of out?.data ?? []) {
        const dir = ref?.path
        if (typeof dir === "string" && path.isAbsolute(dir) && dir !== session.cwd) roots.add(dir)
      }
      return [...roots]
    } catch {
      return []
    }
  }

  /**
   * Records an OpenCode fork that agy can mirror: OpenCode forked through the parent's latest message, and the parent
   * has an agy session with no turn running. The child's first turn then forks agy's session instead of starting a
   * new one, so agy keeps the full context (and its caches) instead of getting a capped text handoff. Forks from an
   * earlier message are not recorded: agy's fork copies the whole session, which would include later messages.
   */
  async noteFork(input: {
    readonly sessionID: string
    readonly parentID: string
    readonly throughLatestMessage: boolean
  }): Promise<boolean> {
    if (!input.throughLatestMessage || this.deps.isDisposed()) return false
    const parent = this.deps.sessions.get(input.parentID)
    if (parent?.activeTurn) return false
    const parentAgyId = parent?.acpSessionId ?? (await this.deps.storage.get(input.parentID))
    if (!parentAgyId) return false
    this.pendingForks.set(input.sessionID, {
      parentID: input.parentID,
      parentAgyId,
      parentActivityAtFork: parent?.lastActivityAt,
    })
    return true
  }

  /** Whether an OpenCode session has an agy session (only Antigravity conversations do). */
  async hasAgySession(sessionID: string): Promise<boolean> {
    return Boolean(this.deps.sessions.get(sessionID)?.acpSessionId ?? (await this.deps.storage.get(sessionID)))
  }

  /** Forks the parent's agy session for a recorded fork; undefined means "start fresh with the text handoff". */
  private async forkFromParent(
    session: BridgeSession,
    proc: AcpProcess,
    mcpServers: RelayServers,
    additionalDirectories: readonly string[],
  ): Promise<AcpSessionResult | undefined> {
    const pending = this.pendingForks.get(session.sessionID)
    if (!pending) return undefined
    this.pendingForks.delete(session.sessionID)
    if (!proc.canForkSessions) return undefined
    // The parent moved on after the fork: agy's copy would contain turns the OpenCode fork does not have.
    if (this.deps.sessions.get(pending.parentID)?.lastActivityAt !== pending.parentActivityAtFork) return undefined
    try {
      const res = await proc.forkSession({
        sessionId: pending.parentAgyId,
        cwd: session.cwd,
        mcpServers,
        additionalDirectories,
      })
      return res.sessionId ? res : undefined
    } catch (err) {
      this.deps.diag(session, "agy could not fork the parent session; starting fresh with the text handoff", err)
      return undefined
    }
  }
}
