// Purpose: turns agy's streamed ACP updates into OpenCode output and decides how a turn ends (clean stop, quota,
// access denied, error).
// Never: starts or resets a session, or decides whether a request may reach agy.
// Invariants: a turn is closed exactly once (open blocks closed, pending relayed calls answered, controller detached),
// and `session.activeTurn` is cleared only when it still is that turn.
import type { LanguageModelV3FinishReason } from "@ai-sdk/provider"
import type { AcpProcess } from "../acp/process.js"
import { type AcpConfigOption, type AcpSessionUpdate, chunkText } from "../acp/protocol.js"
import { ACP_PROVIDER_ID, API_ERROR_CHUNK_PATTERN } from "../prompt/history.js"
import { type AccessBlock, isAccessDeniedError, quotaBucketForModel } from "./access.js"
import type { ModelCatalogStore } from "./catalog-store.js"
import { ACCESS_DENIED_MESSAGE, antigravityError, STOP_REASON_NOTES, UNASKED_ACTION_NOTICE } from "./messages.js"
import { onNativeToolUpdate } from "./native-tools.js"
import type { ProcessPool } from "./process-pool.js"
import type { BridgeSession } from "./session.js"
import {
  advancePrompt,
  appendReasoning,
  appendText,
  buildUsage,
  closeTurnStream,
  emitPart,
  emitTextBlock,
  endTurnWithError,
  promptResult,
  settleTurnOutput,
  type Turn,
} from "./stream.js"

export interface TurnEventsDeps {
  readonly catalogStore: ModelCatalogStore
  readonly procs: ProcessPool
  readonly diag: (session: BridgeSession, message: string) => void
  readonly tripAccessBlock: (reason: string) => AccessBlock
  readonly removeStoredId: (sessionID: string) => Promise<void>
  /** Said once per plugin process; the registry owns the flag, which the up-front notice shares. */
  readonly noteUnaskedAction: (session: BridgeSession, turn: Turn) => void
  /** Logs each ACP update kind the first time it is seen. */
  readonly noteUpdateKind: (kind: string) => void
  /** Keeps the title agy generated for the conversation, for OpenCode's title request (see titles.ts). */
  readonly noteTitle: (session: BridgeSession, title: unknown) => void
}

export class TurnEvents {
  constructor(private readonly deps: TurnEventsDeps) {}

  /**
   * Applies a config option snapshot returned by `set_config_option` (or a `config_option_update` notification). Both
   * carry the same shape, so one entry point keeps the session and the catalogue consistent whichever path produced it.
   *
   * The catalogue part is deliberately narrow: it never rebuilds models from this payload, because a
   * `config_option_update` carries only base ids with no availableModels, so a rebuild would erase every thinking-level
   * variant. It only reacts to an option set that no longer offers `thought_level` (orchestrator models).
   */
  applyConfigOptionSnapshot(session: BridgeSession, options: readonly AcpConfigOption[]): void {
    this.noteReportedMode(session, options.find((o) => o?.id === "mode")?.currentValue)
    this.deps.catalogStore.applyConfigOptions(options)
  }

  private applyConfigOptionUpdate(session: BridgeSession, update: AcpSessionUpdate): void {
    const options = update.configOptions
    if (!Array.isArray(options) || options.length === 0) return
    this.applyConfigOptionSnapshot(session, options)
  }

  /**
   * ACP `session/update` dispatch. Session-level updates apply even between turns; turn-level updates only feed the
   * active turn, and are dropped once an upstream error has stopped it. `session_info_update` only keeps agy's title
   * for OpenCode's own title request (D8): nothing here renames the conversation. Unlisted kinds are ignored on
   * purpose, notably `plan` (the todo list comes from `update_steps`), `available_commands_update` and
   * `user_message_chunk`. Each kind is logged by name the first time it arrives (`noteUpdateKind`), so a newly sent
   * one can be spotted.
   */
  private readonly sessionUpdateHandlers = new Map<string, (session: BridgeSession, update: AcpSessionUpdate) => void>([
    ["config_option_update", (session, update) => this.applyConfigOptionUpdate(session, update)],
    ["current_mode_update", (session, update) => this.noteReportedMode(session, update.currentModeId)],
    ["usage_update", (session, update) => this.onUsage(session, update)],
    ["session_info_update", (session, update) => this.deps.noteTitle(session, update.title)],
  ])

  private readonly turnUpdateHandlers = new Map<
    string,
    (session: BridgeSession, turn: Turn, update: AcpSessionUpdate) => void
  >([
    ["agent_thought_chunk", (_s, turn, update) => this.onThoughtChunk(turn, update)],
    ["agent_message_chunk", (session, turn, update) => this.onMessageChunk(session, turn, update)],
    [
      "tool_call",
      (session, turn, update) => onNativeToolUpdate(turn, update, () => this.deps.noteUnaskedAction(session, turn)),
    ],
    [
      "tool_call_update",
      (session, turn, update) => onNativeToolUpdate(turn, update, () => this.deps.noteUnaskedAction(session, turn)),
    ],
  ])

  handleAcpUpdate(session: BridgeSession, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    this.deps.noteUpdateKind(kind)
    const sessionHandler = this.sessionUpdateHandlers.get(kind)
    if (sessionHandler) {
      sessionHandler(session, update)
      return
    }
    const turn = session.activeTurn
    if (!turn || turn.state.phase === "stopped" || turn.endedWith) return
    this.turnUpdateHandlers.get(kind)?.(session, turn, update)
  }

  /**
   * `applyAgentMode` skips the request when the mode it last set still holds. If agy reports a different mode (it
   * switched by itself), that memory is stale: forget it so the next turn sets the mode OpenCode's agent wants again.
   */
  private noteReportedMode(session: BridgeSession, mode: unknown): void {
    if (typeof mode !== "string" || session.lastModeApplied === undefined || mode === session.lastModeApplied) return
    session.lastModeApplied = undefined
    this.deps.diag(session, `agy reported mode ${mode} on its own; the next turn sets the mode again`)
  }

  private onUsage(session: BridgeSession, update: AcpSessionUpdate): void {
    if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
      session.lastContextUsed = update.used
    }
  }

  /** Logs once, by kind and content type only, a chunk that carries something other than text (it is not shown). */
  private noteNonTextChunk(update: AcpSessionUpdate): void {
    const content = update.content
    if (!content || Array.isArray(content) || typeof content !== "object") return
    const type = (content as { readonly type?: unknown }).type
    if (typeof type === "string" && type !== "text") {
      this.deps.noteUpdateKind(`${update.sessionUpdate} with ${type.slice(0, 40)} content (not shown)`)
    }
  }

  private onThoughtChunk(turn: Turn, update: AcpSessionUpdate): void {
    const text = chunkText(update)
    if (typeof text !== "string") this.noteNonTextChunk(update)
    if (typeof text === "string" && text.length > 0) appendReasoning(turn, text)
  }

  private onMessageChunk(session: BridgeSession, turn: Turn, update: AcpSessionUpdate): void {
    const text = chunkText(update)
    if (typeof text !== "string") this.noteNonTextChunk(update)
    if (typeof text !== "string" || text.length === 0) return

    // agy reports upstream API failures as an `API error (attempt N)` line in its reply: stop the turn instead of
    // streaming it as an answer. Anything else is the answer, even when it mentions an error code.
    if (API_ERROR_CHUNK_PATTERN.test(text)) {
      advancePrompt(turn, { type: "refused" })
      if (isAccessDeniedError(text)) {
        this.stopOnAccessDenied(session, turn, text, text.trim(), session.proc, session.acpSessionId)
      } else {
        this.stopOnQuota(session, turn, text.trim(), session.lastModelId ?? "", session.proc, session.acpSessionId)
      }
      return
    }

    appendText(turn, text)
  }

  /**
   * Access-level refusal (403 / PERMISSION_DENIED): the account is not, or no longer, allowed to use the service.
   * Trips the persistent access block, kills the process and ends the turn. Never retried: retrying a denied account
   * is the automated loop that turns a block into a suspension.
   */
  stopOnAccessDenied(
    session: BridgeSession,
    turn: Turn,
    raw: string,
    shown: string,
    proc: AcpProcess | undefined,
    cancelSessionId: string | undefined,
  ): void {
    this.deps.tripAccessBlock(raw)
    void this.deps.removeStoredId(session.sessionID)
    if (proc) {
      this.deps.procs.retire(proc)
    }
    if (session.proc === proc) {
      session.proc = undefined
      session.acpSessionId = undefined
    }
    session.lastModelId = undefined
    session.lastModeApplied = undefined
    session.settlingPrompt = undefined
    if (proc) {
      if (!proc.isClosed && cancelSessionId) proc.notifyCancel(cancelSessionId)
      // Kill even when stdio already closed: the child may still be alive, and a denied account must not keep one.
      proc.killImmediate()
    }
    this.finishTurnWithError(session, turn, antigravityError(403, `${ACCESS_DENIED_MESSAGE}\n${shown}`))
  }

  /**
   * Quota exhaustion: report it and end this turn after one attempt. No local gating or timer: the vendor owns quota
   * windows and retry pacing, and a local timer would only hide the real error.
   */
  stopOnQuota(
    session: BridgeSession,
    turn: Turn,
    shown: string,
    bucketModelId: string,
    proc: AcpProcess | undefined,
    cancelSessionId: string | undefined,
  ): void {
    const bucket = quotaBucketForModel(bucketModelId)
    if (proc && !proc.isClosed && cancelSessionId) proc.notifyCancel(cancelSessionId)
    this.finishTurnWithError(
      session,
      turn,
      antigravityError(
        402,
        `Antigravity reported a ${bucket} quota limit — this turn stopped after one attempt (no automatic retry):\n${shown}`,
      ),
    )
  }

  /**
   * Ends the turn with a provider error OpenCode shows natively (quota, access denied): what agy already streamed is
   * closed first, and calls still waiting for OpenCode are answered with the same reason.
   */
  private finishTurnWithError(session: BridgeSession, turn: Turn, error: Error): void {
    if (endTurnWithError(turn, error, error.message)) return
    if (session.activeTurn === turn) session.activeTurn = undefined
  }

  finalizeTurnStop(session: BridgeSession, turn: Turn): void {
    settleTurnOutput(turn, "Turn ended before OpenCode tool dispatch.")
    if (turn.needsNotice) emitTextBlock(turn, `\n\n${UNASKED_ACTION_NOTICE}`, true)

    // An early stop finishes as "other" with a note saying why. Never "length": OpenCode then continues on its own
    // with a message nobody typed. Never "content-filter": a failure OpenCode may retry. Either would send agy a turn
    // no person asked for (R10).
    const stopReason = promptResult(turn)?.stopReason
    const note = stopReason && Object.hasOwn(STOP_REASON_NOTES, stopReason) ? STOP_REASON_NOTES[stopReason] : undefined
    if (note) emitTextBlock(turn, `\n\n${note}`, false)
    const unified: LanguageModelV3FinishReason["unified"] = note ? "other" : "stop"

    emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage: buildUsage(promptResult(turn)?.usage, session.lastContextUsed),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })

    closeTurnStream(turn)
    if (session.activeTurn === turn) {
      session.activeTurn = undefined
    }
  }
}
