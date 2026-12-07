// Purpose: one `agy acp` child process per conn: spawn it, speak newline-delimited JSON-RPC over stdio, and shut it
// down without leaving anything behind.
// Never: passes an identity or endpoint flag, approves a permission on its own, or keeps writing to a closed process.
// Invariants: every pending request settles exactly once (answer, error, abort, timeout, exit); a process stopped on
// purpose is reported as such once, never twice; agy's own login and environment are left untouched.
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import type {
  AcpAuthMethodId,
  AcpConfigResult,
  AcpContentBlock,
  AcpElicitationRequestParams,
  AcpElicitationResponse,
  AcpInitializeResult,
  AcpMcpServerHttp,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
  AcpPromptResult,
  AcpSessionResult,
  AcpSessionUpdate,
} from "./protocol.js"
import { asRecord } from "./protocol.js"

/** Best-effort cleanup: a stream or listener may already be gone, and that is never an error. */
function bestEffort(action: () => void): void {
  try {
    action()
  } catch {}
}

/** `agy` itself could not be found: the person has to install it, and nothing retries. */
export class AgyNotFoundError extends Error {
  constructor(binary: string) {
    super(
      `The Antigravity CLI ("${binary}") is not installed where this plugin can see it. Install it, sign in once by running "agy", and keep "agy" on PATH, or point AGY_BIN at it.`,
    )
    this.name = "AgyNotFoundError"
  }
}

/**
 * ACP client identity sent during `initialize`. One place, so it cannot drift from package.json, and deliberately
 * *not* dressed up as a Google IDE client: agy reports this to telemetry, and claiming another client's identity is
 * what the Antigravity terms prohibit.
 */
export const CLIENT_NAME = "opencode-agy-agent"

export const CLIENT_VERSION = "0.1.0"

/**
 * Oldest `agy acp` this provider is known to work against. Older binaries fail in ways that look like bugs here
 * (`session/resume` missing, different usage and thought reporting), so they are refused with "run `agy update`".
 */
const MINIMUM_AGY_VERSION = "1.5.25"

/** Whether `version` is at least `minimum`, segment by segment. An unreadable version is never enough. */
export function versionAtLeast(version: string, minimum: string): boolean {
  const have = numericVersion(version)
  const need = numericVersion(minimum)
  if (!have || !need) return false
  for (let index = 0; index < Math.max(have.length, need.length); index++) {
    const ours = have[index] ?? 0
    const theirs = need[index] ?? 0
    if (ours !== theirs) return ours > theirs
  }
  return true
}

/** The error to show when the CLI is too old (or does not say), or `undefined` when it is fine. */
export function agyVersionError(version: string | undefined): Error | undefined {
  if (version && versionAtLeast(version, MINIMUM_AGY_VERSION)) return undefined
  const detail = version
    ? `Antigravity CLI ${version} is too old; ${MINIMUM_AGY_VERSION} or later is required.`
    : "Antigravity CLI did not report its version, so compatibility could not be checked."
  return new Error(`${detail} Run \`agy update\`, then try again.`)
}

type PermissionHandler = (params: AcpPermissionRequestParams) => Promise<AcpPermissionOutcome>
type ElicitationHandler = (params: AcpElicitationRequestParams) => Promise<AcpElicitationResponse>

export interface AcpProcessOptions {
  readonly cwd: string
  readonly binaryPath?: string
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void
  readonly onPermissionRequest?: PermissionHandler
  /** Answers form elicitations such as `ask_question`. Without it, forms are declined. */
  readonly onElicitation?: ElicitationHandler
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void
  readonly onLog?: (level: "warn" | "debug", message: string, meta?: Record<string, unknown>) => void
}

/** One request waiting for agy's answer, with the ways it can end prematurely. */
interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  /** Clears the timer, removes the abort listener and drops the entry. */
  readonly forget: () => void
}

/** ACP's `auth_required` error code: the request needs a signed-in agent. */
export const ACP_AUTH_REQUIRED = -32000
/** JSON-RPC's "method not found". */
const METHOD_NOT_FOUND = -32601

/** An error agy answered a request with. `code` is its JSON-RPC / ACP error code, when it sent one. */
export class AcpRpcError extends Error {
  constructor(
    message: string,
    readonly code: unknown,
  ) {
    super(message)
    this.name = "AcpRpcError"
  }
}

type JsonRpcId = number | string

/** One JSON-RPC line from agy, before anything about it is checked. */
interface JsonRpcMessage {
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: unknown
}

/** A single line agy writes may not exceed this; a longer unfinished line means the output is unusable. */
const MAX_UNFINISHED_LINE_BYTES = 16 * 1024 * 1024

/** How many stderr lines are kept for an exit message. */
const MAX_STDERR_LINES = 200

/** One stderr line kept for an exit message; longer ones are cut, so 200 lines stay a few hundred KB at most. */
const MAX_STDERR_LINE_CHARS = 2_000

const KNOWN_AUTH_METHODS: readonly string[] = ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]

/**
 * Resolves which ACP auth method to use: `OPENCODE_AGY_AUTH_METHOD` when it names a known one, else
 * `gemini-api-key` when `GEMINI_API_KEY` is set, else the consumer default `oauth-personal`.
 */
export function resolveAcpAuthMethod(env: NodeJS.ProcessEnv = process.env): AcpAuthMethodId {
  // Case does not matter: `OAuth-Personal` means `oauth-personal`, not "unset" (which could pick an API key instead).
  const chosen = env.OPENCODE_AGY_AUTH_METHOD?.trim().toLowerCase()
  if (chosen && KNOWN_AUTH_METHODS.includes(chosen)) return chosen as AcpAuthMethodId
  return env.GEMINI_API_KEY?.trim() ? "gemini-api-key" : "oauth-personal"
}

const OAUTH_COLLIDING_ENV_KEYS: readonly string[] = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
]

/**
 * The environment for the child process. A browser sign-in (`oauth-personal` / `oauth-business`) is scrubbed of
 * ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS`, so a stray key never collides with
 * the login; they stay for `gemini-api-key` and `agent-platform`. Windows compares variable names case-insensitively.
 */
export function buildAgySpawnEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const method = resolveAcpAuthMethod(source)
  const browserSignIn = method === "oauth-personal" || method === "oauth-business"
  if (!browserSignIn) return { ...source }

  const collides = (key: string) =>
    OAUTH_COLLIDING_ENV_KEYS.some((gone) =>
      platform === "win32" ? key.toLowerCase() === gone.toLowerCase() : key === gone,
    )
  return Object.fromEntries(Object.entries(source).filter(([key]) => !collides(key)))
}

/**
 * The exact argv used to start `agy acp`.
 *
 * Kept pure and exported so the account-safety invariants can be asserted in tests. In particular the plugin must
 * NEVER pass `--agent <name>`: Antigravity bills conversations run by a custom agent at a higher quota rate than the
 * default agent (confirmed by Google, measured at ~4x per token), and this provider is meant to run the default one.
 * Its subagents are billed the same way, so there is no safe place for the flag.
 */
export function buildAcpArgs(): string[] {
  // Extra workspace roots travel per session as ACP `additionalDirectories`, not as spawn flags.
  return ["acp", "--stdio", "--process-per-session"]
}

/** Parameters shared by session/new, session/resume and session/fork. */
export interface SessionParams {
  readonly cwd: string
  readonly mcpServers?: readonly AcpMcpServerHttp[]
  /** Extra workspace roots (absolute paths). Only sent when non-empty. */
  readonly additionalDirectories?: readonly string[]
}

/**
 * One `agy acp` child process speaking ACP over stdio: spawn, JSON-RPC in both directions, shutdown.
 *
 * Invariants: a closed process never writes; every pending request settles exactly once (answer, error, abort,
 * timeout, exit); a process stopped on purpose is reported as such once, never twice.
 */
export class AcpProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly binaryPath: string
  private requestSeq = 1
  private readonly pending = new Map<number, PendingRequest>()
  /** The unfinished end of the last stdout chunk: ACP messages are newline-delimited. */
  private lineRemainder = ""
  private readonly stdoutDecoder = new StringDecoder("utf8")
  private readonly stderrDecoder = new StringDecoder("utf8")
  private readonly stderrLines: string[] = []
  private stderrRemainder = ""
  private stopped = false
  private exitReported = false
  /** Set once a stop was sent; shared by later callers, which wait for the same exit. */
  private stopping: Promise<void> | undefined

  // agy's advertised capabilities, read once from `initialize`.
  agentVersion: string | undefined
  canForkSessions = false
  supportsAdditionalDirectories = false
  acceptsImages = false

  constructor(private readonly options: AcpProcessOptions) {
    const binaryPath = options.binaryPath ?? resolveAgyBinary()
    this.binaryPath = binaryPath
    this.child = spawn(binaryPath, buildAcpArgs(), {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildAgySpawnEnv(),
      // Its own process group, so a stop reaches everything agy started (not on Windows, see `signalProcess`).
      detached: process.platform !== "win32",
      // Windows would otherwise open a console window per child; closing it kills the ACP session. stdio is piped,
      // so nothing is drawn there. No-op elsewhere.
      windowsHide: true,
    })
    this.wireStdin()
    this.wireStdout()
    this.wireStderr()
    this.wireProcess()
  }

  get isClosed(): boolean {
    return this.stopped
  }

  private wireStdin(): void {
    this.child.stdin.on("error", (err) => {
      this.stopped = true
      this.failAllPending(err)
    })
  }

  /** ACP is newline-delimited JSON. The kept buffer is always the unfinished tail of the last chunk. */
  private wireStdout(): void {
    this.child.stdout.on("error", () => {})
    this.child.stdout.on("data", (chunk: Buffer) => this.readStdout(this.stdoutDecoder.write(chunk)))
  }

  private readStdout(text: string): void {
    // Everything up to the last newline is complete lines; the rest is the unfinished next one, kept until it ends.
    const lastBreak = text.lastIndexOf("\n")
    if (lastBreak === -1) {
      this.keepTail(this.lineRemainder + text)
      return
    }
    const complete = this.lineRemainder + text.slice(0, lastBreak)
    // The unfinished tail is kept before any line is handled, so a handler that throws cannot lose it.
    this.lineRemainder = ""
    this.keepTail(text.slice(lastBreak + 1))
    for (const line of complete.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      // Each line on its own: a failure in one (a consumer that throws) must not drop the lines after it.
      try {
        this.handleLine(trimmed)
      } catch (err) {
        this.options.onLog?.("warn", "Handling an ACP message failed", { error: messageOf(err) })
      }
    }
  }

  private keepTail(tail: string): void {
    this.lineRemainder = tail
    if (this.lineRemainder.length <= MAX_UNFINISHED_LINE_BYTES) return
    this.lineRemainder = ""
    this.failAllPending(
      new Error(
        `ACP stdout buffer overflow: exceeded ${MAX_UNFINISHED_LINE_BYTES} bytes; agy output too large, killing process`,
      ),
    )
    this.killImmediate()
  }

  /** Keeps the last few stderr lines for the exit message, whole lines joined across chunks. */
  private wireStderr(): void {
    this.child.stderr.on("error", () => {})
    this.child.stderr.on("data", (chunk: Buffer) => {
      const lines = `${this.stderrRemainder}${this.stderrDecoder.write(chunk)}`.split(/\r?\n/)
      // One character past the cap, so a line that arrives in pieces is still known to be cut.
      this.stderrRemainder = (lines.pop() ?? "").slice(0, MAX_STDERR_LINE_CHARS + 1)
      for (const line of lines) this.keepStderrLine(line)
    })
  }

  private keepStderrLine(line: string): void {
    if (!line.trim()) return
    this.stderrLines.push(
      line.length > MAX_STDERR_LINE_CHARS ? `${line.slice(0, MAX_STDERR_LINE_CHARS)}... (line truncated)` : line,
    )
    if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift()
  }

  /** The kept stderr lines, plus an unfinished last line (agy exited before writing its newline). */
  private stderrTailToReport(): string {
    if (this.stderrRemainder) {
      this.keepStderrLine(this.stderrRemainder)
      this.stderrRemainder = ""
    }
    return this.stderrLines.join("\n")
  }

  private wireProcess(): void {
    this.child.on("error", (err) => {
      this.stopped = true
      this.failAllPending(this.spawnError(err))
    })
    for (const event of ["exit", "close"] as const) {
      this.child.on(event, (code: number | null, signal: NodeJS.Signals | null) => this.onProcessGone(code, signal))
    }
  }

  /**
   * Why the spawn failed. `ENOENT` means either that `agy` is missing or that the working folder is (a conversation
   * whose folder was deleted or moved); only the first should tell the person to install `agy`.
   */
  private spawnError(err: Error): Error {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? this.notStartedError() : err
  }

  /** The process never started: its working folder is gone, or else `agy` is not where it was looked for. */
  private notStartedError(): Error {
    if (!isDirectory(this.options.cwd)) {
      return new Error(`The conversation's folder (${this.options.cwd}) no longer exists, so agy cannot start in it.`)
    }
    return new AgyNotFoundError(this.binaryPath)
  }

  private onProcessGone(code: number | null, signal: NodeJS.Signals | null): void {
    this.stopped = true
    const tail = this.stderrTailToReport()
    this.failAllPending(
      new Error(`agy acp exited unexpectedly (code=${code}, signal=${signal})${tail ? `\n${tail}` : ""}`),
    )
    if (this.exitReported) return
    this.exitReported = true
    this.options.onExit?.(code, signal, tail)
  }

  /** Signals the whole group (what agy started included); Windows gets `taskkill` for a hard stop. */
  private signalProcess(sig: NodeJS.Signals): void {
    const pid = this.child.pid
    if (pid === undefined) {
      this.killChild(sig)
      return
    }
    if (process.platform === "win32") {
      this.terminateGroup(pid, sig)
      return
    }
    try {
      process.kill(-pid, sig)
    } catch {
      this.killChild(sig)
    }
  }

  /** Windows has no process groups: a hard stop goes through `taskkill /T`, anything else to the child alone. */
  private terminateGroup(pid: number, sig: NodeJS.Signals): void {
    if (sig !== "SIGKILL") {
      this.killChild(sig)
      return
    }
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {})
    } catch {
      this.killChild(sig)
    }
  }

  private killChild(sig: NodeJS.Signals): void {
    bestEffort(() => this.child.kill(sig))
  }

  private closePipes(): void {
    bestEffort(() => this.child.stdin.end?.())
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      bestEffort(() => (stream as unknown as { destroy?: () => void }).destroy?.())
    }
  }

  /** Marks the process closed and settles every request still waiting. */
  private markClosed(reason: string): void {
    this.stopped = true
    this.failAllPending(new Error(reason))
  }

  private hasExited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null
  }

  private failAllPending(err: Error): void {
    for (const request of [...this.pending.values()]) {
      request.forget()
      request.reject(err)
    }
  }

  private write(payload: unknown): boolean {
    if (
      this.stopped ||
      this.hasExited() ||
      !this.child.stdin.writable ||
      (this.child.stdin as unknown as { destroyed?: boolean }).destroyed
    ) {
      return false
    }
    let frame: string
    try {
      frame = `${JSON.stringify(payload)}\n`
    } catch {
      // Circular or otherwise unserialisable payload: never throw out of write(), and never emit half a frame.
      this.options.onLog?.("warn", "Dropping non-serializable ACP frame", {
        method: (payload as { method?: unknown } | undefined)?.method,
      })
      return false
    }
    try {
      // The write callback runs later, so its error cannot come back through this return value. A failed write tears
      // the stream down and stdin's "error" handler turns that into failAllPending(); here we only report acceptance.
      this.child.stdin.write(frame)
      return true
    } catch {
      return false
    }
  }

  private handleLine(line: string): void {
    let message: JsonRpcMessage
    try {
      // Anything that parses to a non-object (`null`, a number) carries nothing: read it as `{}`.
      message = asRecord<JsonRpcMessage>(JSON.parse(line))
    } catch {
      // Its length only: the line may carry prompt or file text, which is never logged.
      this.options.onLog?.("warn", "Ignoring malformed ACP JSON line", { length: line.length })
      return
    }

    // A response to one of our requests.
    if (message.id !== undefined && message.method === undefined) {
      this.settleResponse(message)
      return
    }

    // agy asking us something (a permission decision, a question).
    if (message.id !== undefined && typeof message.method === "string") {
      void this.handleServerRequest(message.id as JsonRpcId, message.method, message.params)
      return
    }

    // A notification.
    const params = asRecord<{ readonly sessionId?: unknown; readonly update?: unknown }>(message.params)
    if (message.method !== "session/update" || !params.update) return
    this.options.onUpdate?.(String(params.sessionId ?? ""), params.update as AcpSessionUpdate)
  }

  private settleResponse(message: JsonRpcMessage): void {
    const id = Number(message.id)
    const request = this.pending.get(id)
    if (!request) {
      this.options.onLog?.("debug", "Ignoring late ACP response for removed request", { id: message.id })
      return
    }
    request.forget()
    if (!message.error) {
      request.resolve(message.result)
      return
    }
    const error = asRecord<{ readonly code?: unknown; readonly message?: unknown }>(message.error)
    const text =
      typeof error.message === "string"
        ? `${error.message}${error.code !== undefined ? ` (ACP code ${error.code})` : ""}`
        : JSON.stringify(message.error)
    request.reject(new AcpRpcError(text, error.code))
  }

  private async handleServerRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    const handlers: Record<string, (params: unknown) => Promise<unknown>> = {
      "session/request_permission": async (p) => ({
        outcome: await this.onPermission(p as AcpPermissionRequestParams),
      }),
      "elicitation/create": (p) => this.onElicitation((p ?? {}) as AcpElicitationRequestParams),
    }
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined
    if (!handler) {
      const message = `Unsupported client method: ${method}`
      this.write({ jsonrpc: "2.0", id, error: { code: METHOD_NOT_FOUND, message } })
      return
    }
    this.write({ jsonrpc: "2.0", id, result: await handler(params) })
  }

  private async onPermission(params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    try {
      return this.options.onPermissionRequest
        ? await this.options.onPermissionRequest(params)
        : await this.refuseWithoutHandler(params)
    } catch (err) {
      this.options.onLog?.("warn", "onPermissionRequest failed; auto-cancelling", { error: messageOf(err) })
      return { outcome: "cancelled" }
    }
  }

  private async onElicitation(params: AcpElicitationRequestParams): Promise<AcpElicitationResponse> {
    try {
      return this.options.onElicitation ? await this.options.onElicitation(params) : { action: "decline" }
    } catch (err) {
      this.options.onLog?.("warn", "onElicitation failed; cancelling", { error: messageOf(err) })
      return { action: "cancel" }
    }
  }

  /**
   * Without a permission handler nobody can decide, so the request is refused, never approved (R9). Only model
   * discovery runs without a handler, and it sends no prompt, so agy has nothing to ask it.
   */
  private async refuseWithoutHandler(params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    const reject = (params?.options ?? []).find((option) => option.kind === "reject_once")
    return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" }
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (this.stopped) return Promise.reject(new Error(`Cannot call ${method}: agy acp process is closed`))
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error(`ACP request ${method} aborted`))

    const id = this.requestSeq++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const forget = () => {
        clearTimeout(timer)
        bestEffort(() => signal?.removeEventListener("abort", abort))
        this.pending.delete(id)
      }
      const giveUp = (reason: Error) => {
        if (!this.pending.has(id)) return
        forget()
        reject(reason)
      }
      const abort = () => giveUp((signal?.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`))
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => giveUp(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`)), timeoutMs)
      }

      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, forget })
      bestEffort(() => signal?.addEventListener("abort", abort, { once: true }))

      if (this.write({ jsonrpc: "2.0", id, method, params })) return
      forget()
      reject(
        this.child.pid === undefined
          ? this.notStartedError()
          : new Error(`Cannot write ${method}: agy acp pipe is closed`),
      )
    })
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params })
  }

  /**
   * Starts the session and reads what agy supports. A binary that is too old throws here, so it surfaces as
   * "run `agy update`" instead of a later, unrelated-looking ACP failure.
   */
  initialize(): Promise<AcpInitializeResult> {
    return this.request(
      "initialize",
      {
        protocolVersion: 1,
        // Form elicitation makes agy send `ask_question` as `elicitation/create`, which carries multiple questions,
        // multi-select and typed answers.
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      },
      15_000,
    ).then((raw) => {
      const result = asRecord<AcpInitializeResult>(raw)
      const version = result.agentInfo?.version
      this.agentVersion = typeof version === "string" ? version : undefined
      this.canForkSessions = advertised(result.agentCapabilities?.sessionCapabilities?.fork)
      this.supportsAdditionalDirectories = advertised(
        result.agentCapabilities?.sessionCapabilities?.additionalDirectories,
      )
      this.acceptsImages = result.agentCapabilities?.promptCapabilities?.image === true
      const tooOld = agyVersionError(this.agentVersion)
      if (tooOld) throw tooOld
      return result
    })
  }

  newSession(params: SessionParams): Promise<AcpSessionResult> {
    return this.request("session/new", sessionPayload(params), 30_000).then(asRecord<AcpSessionResult>)
  }

  resumeSession(params: SessionParams & { readonly sessionId: string }): Promise<AcpSessionResult> {
    return this.request("session/resume", sessionPayload(params, params.sessionId), 20_000).then(
      asRecord<AcpSessionResult>,
    )
  }

  /**
   * ACP `session/fork`: a new session that starts with the source session's whole history, without replaying it as a
   * prompt. Only valid when `canForkSessions` is true.
   */
  forkSession(params: SessionParams & { readonly sessionId: string }): Promise<AcpSessionResult> {
    return this.request("session/fork", sessionPayload(params, params.sessionId), 20_000).then(
      asRecord<AcpSessionResult>,
    )
  }

  setModel(sessionId: string, modelId: string): Promise<unknown> {
    return this.request("session/set_model", { sessionId, modelId }, 10_000)
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigResult> {
    return this.request("session/set_config_option", { sessionId, configId, value }, 10_000).then(
      asRecord<AcpConfigResult>,
    )
  }

  /**
   * Explicit ACP authentication against the local `agy acp` server: only a method id is ever sent, never a
   * credential, because agy signs in with its own login or environment. Already-signed-in and unknown-method
   * errors resolve `undefined`, so cached auth keeps working and older servers stay usable.
   */
  async authenticate(): Promise<unknown> {
    const methodId = resolveAcpAuthMethod()
    if (methodId === "gemini-api-key" && !process.env.GEMINI_API_KEY?.trim()) {
      throw new Error(
        'ACP auth method "gemini-api-key" requires GEMINI_API_KEY to be set. Set GEMINI_API_KEY or choose another method via OPENCODE_AGY_AUTH_METHOD (oauth-personal | oauth-business | gemini-api-key | agent-platform).',
      )
    }
    try {
      return await this.request("authenticate", { methodId }, 10_000)
    } catch (err) {
      if (err instanceof AcpRpcError && err.code === METHOD_NOT_FOUND) return undefined
      const message = messageOf(err)
      if (/Method not found|Unsupported client method/.test(message)) return undefined
      if (/already (authenticated|logged in|signed in)/i.test(message)) return undefined
      throw err
    }
  }

  prompt(
    sessionId: string,
    prompt: readonly AcpContentBlock[],
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<AcpPromptResult> {
    return this.request<AcpPromptResult>(
      "session/prompt",
      { sessionId, prompt },
      options?.timeoutMs ?? 0,
      options?.signal,
    )
  }

  notifyCancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId })
  }

  cancel(sessionId: string): Promise<boolean> {
    return Promise.resolve(this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }))
  }

  closeSession(sessionId: string): Promise<unknown> {
    return this.request("session/close", { sessionId }, 5_000).catch(() => undefined)
  }

  /** Stops now: SIGTERM, then SIGKILL half a second later if it is still there. Streams close with the process. */
  killImmediate(): void {
    if (this.hasExited()) {
      this.markClosed("AcpProcess halted immediately")
      this.closePipes()
      this.killGroupRemains()
      return
    }
    if (this.stopping) return
    this.markClosed("AcpProcess halted immediately")
    this.stopping = this.stopWithin(500)
  }

  /** Closes stdin, asks the process to stop, and resolves once it is gone (or after 1.5s, killed). */
  async dispose(): Promise<void> {
    if (this.hasExited()) {
      this.markClosed("AcpProcess disposed")
      this.closePipes()
      this.killGroupRemains()
      return
    }
    // `stopped` alone does not mean a stop was sent: a pipe error marks the process closed while it still runs.
    if (!this.stopping) {
      this.markClosed("AcpProcess disposed")
      bestEffort(() => this.child.stdin.end())
      this.stopping = this.stopWithin(1_500)
    }
    await this.stopping
  }

  /**
   * SIGTERM to the process group, SIGKILL after `graceMs` if the process is still there; resolves once it is gone.
   * Anything the group left behind (a tool that ignored SIGTERM) is then killed too.
   */
  private stopWithin(graceMs: number): Promise<void> {
    this.signalProcess("SIGTERM")
    return new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(escalate)
        this.closePipes()
        this.killGroupRemains()
        resolve()
      }
      const escalate = setTimeout(() => {
        this.signalProcess("SIGKILL")
        finish()
      }, graceMs)
      escalate.unref?.()
      this.child.once("exit", finish)
      this.child.once("close", finish)
    })
  }

  /** Kills what is left of the process group once its leader is gone (not on Windows, which has no groups here). */
  private killGroupRemains(): void {
    const pid = this.child.pid
    if (pid === undefined || process.platform === "win32") return
    bestEffort(() => process.kill(-pid, "SIGKILL"))
  }
}

/** Where `agy` lives: `AGY_BIN`, then `PATH`, then the places each platform installs it. */
export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AGY_BIN?.trim()
  if (fromEnv) return fromEnv

  const home = env.HOME || env.USERPROFILE || os.homedir()
  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"]
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean)

  const onPath = pathDirs.flatMap((dir) => names.map((name) => path.join(dir, name)))
  const pathHit = onPath.find(isExecutableFile)
  if (pathHit) return pathHit

  const installDirs =
    process.platform === "win32"
      ? [
          env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin") : "",
          home ? path.join(home, ".local", "bin") : "",
        ]
      : [
          ...(home ? [path.join(home, ".local", "bin"), path.join(home, "bin")] : []),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/opt/Antigravity/bin",
          "/usr/bin",
        ]
  const installed = installDirs.filter(Boolean).flatMap((dir) => names.map((name) => path.join(dir, name)))
  const installHit = installed.find(isExecutableFile)
  if (installHit) return installHit

  // Nothing found: the spawn reports ENOENT, which becomes AgyNotFoundError with this name in it.
  return "agy"
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

/** A path that exists, is a file, and may be executed (Windows only needs it to exist). */
function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false
    fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * `1.5.17` as `[1, 5, 17]`, read from the first dotted number in the text, so `v1.6.0` or `1.6.0 (build 7)` read as
 * `1.6.0`; pre-release and build suffixes are ignored. `undefined` when there is no number at all.
 */
function numericVersion(value: string): number[] | undefined {
  const found = /\d+(?:\.\d+)*/.exec(value)?.[0]
  return found ? found.split(".").map((part) => Number(part)) : undefined
}

function rootsField(dirs: readonly string[] | undefined): { additionalDirectories?: string[] } {
  return dirs && dirs.length > 0 ? { additionalDirectories: [...dirs] } : {}
}

/** The JSON-RPC params shared by session/new, session/resume and session/fork. */
function sessionPayload(params: SessionParams, sessionId?: string): Record<string, unknown> {
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    cwd: params.cwd,
    mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    ...rootsField(params.additionalDirectories),
  }
}

/** `fork` and `additionalDirectories` are capabilities when present and not explicitly `false`/`null`. */
function advertised(capability: unknown): boolean {
  return capability !== undefined && capability !== null && capability !== false
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
