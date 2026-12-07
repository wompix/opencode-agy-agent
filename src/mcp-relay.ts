// Purpose: the loopback relay that serves OpenCode's tools to agy over MCP for one session.
// Never: listens off 127.0.0.1, guesses which session a caller belongs to, or hands a tool call to another turn.
// Invariants: every request carries its own session's bearer token, so one session's token never reaches another
// session's tools; a `tools/call` is aborted when agy closes its
// connection; tool schemas are repaired on a copy, so the schema a caller supplied is never modified.
import crypto from "node:crypto"
import http from "node:http"
import { CLIENT_VERSION } from "./acp/process.js"
import type { AcpMcpServerHttp } from "./acp/protocol.js"
import { stripUnsafeInternalLines } from "./prompt/history.js"

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

/** One piece of text in a tool's answer; the relay only ever speaks text. */
interface McpTextContent {
  readonly type: "text"
  readonly text: string
}

export interface McpCallToolResult {
  readonly content: ReadonlyArray<McpTextContent>
  readonly isError?: boolean
}

type GetTools = (sessionID: string) => McpToolDescriptor[]
type CallTool = (sessionID: string, toolName: string, args: unknown, signal: AbortSignal) => Promise<McpCallToolResult>

export interface McpRelayHandlers {
  readonly getTools: GetTools
  readonly callTool: CallTool
}

/** Largest request body the relay reads; agy's tool calls are far smaller. */
const MAX_BODY_BYTES = 16 * 1024 * 1024

const SERVER_INFO = {
  name: "opencode-relay",
  title: "OpenCode Code Mode & Tool Relay",
  version: CLIENT_VERSION,
}

/** Points at the tools' own descriptions, which OpenCode keeps current (configured agents, namespaces, models). */
const SERVER_INSTRUCTIONS =
  "OpenCode's tools, relayed. Each tool's description says how to use it: `execute` runs JavaScript in OpenCode Code " +
  "Mode, and `subagent` starts an OpenCode subagent."

const KNOWN_METHODS: ReadonlySet<string> = new Set([
  "server/discover",
  "ping",
  "initialize",
  "tools/list",
  "tools/call",
])

export class McpRelayServer {
  /** Never leaves this object: each session's token is derived from it (`tokenFor`). */
  private readonly secret: Buffer
  private server?: http.Server
  private port = 0
  private listening = false
  /** Bumped on every start and stop: a start whose number changed was overtaken. */
  private generation = 0
  private starting?: Promise<void>

  constructor(private readonly handlers: McpRelayHandlers) {
    // Session tokens are bearer secrets agy keeps: never guessable, never shared between sessions, never reused by
    // another plugin load.
    this.secret = crypto.randomBytes(32)
  }

  /**
   * The bearer token for one session: an HMAC of its id under the relay's secret. Stable for the relay's lifetime (a
   * resumed agy session presents the same one) and useless for any other session's path.
   */
  tokenFor(sessionID: string): string {
    return crypto.createHmac("sha256", this.secret).update(sessionID, "utf8").digest("hex")
  }

  async start(): Promise<void> {
    if (this.listening && this.port > 0) return
    if (this.starting) return this.starting
    const generation = ++this.generation
    this.starting = this.listen(generation)
    try {
      await this.starting
    } finally {
      this.starting = undefined
    }
  }

  /** Binds an ephemeral loopback port. A failure, or a stop during startup, closes the server again. */
  private async listen(generation: number): Promise<void> {
    const server = http.createServer((request, response) => void this.handleHttp(request, response))
    this.server = server
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.once("close", () => reject(new Error("McpRelayServer stopped during startup")))
        server.listen(0, "127.0.0.1", resolve)
      })
      // `stop()` may have landed while the port was being bound.
      if (this.generation !== generation) throw new Error("McpRelayServer stopped during startup")
      const address = server.address()
      if (!address || typeof address === "string") {
        throw new Error("McpRelayServer failed to bind an ephemeral TCP port")
      }
      this.port = address.port
      this.listening = true
    } catch (err) {
      if (this.server === server) this.server = undefined
      this.port = 0
      this.listening = false
      closeNow(server)
      throw err
    }
  }

  /** Forgets the server and its port, and hands the server back to be closed. */
  private detach(): http.Server | undefined {
    const server = this.server
    this.server = undefined
    this.listening = false
    this.port = 0
    return server
  }

  urlForSession(sessionID: string): string {
    if (!this.listening || !this.port) throw new Error("McpRelayServer has not started")
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(sessionID)}`
  }

  authHeaders(sessionID: string): NonNullable<AcpMcpServerHttp["headers"]> {
    return [{ name: "Authorization", value: `Bearer ${this.tokenFor(sessionID)}` }]
  }

  async stop(): Promise<void> {
    this.generation++
    const server = this.detach()
    if (!server) return

    try {
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    } catch {}

    await closeWithin(server, 1_500)
  }

  private async handleHttp(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const sessionID = this.routeRequest(request, response)
      if (sessionID === undefined) return
      const message = await this.readMessage(request, response)
      if (message) await this.handleMessage(sessionID, message, response)
    } catch (err) {
      this.sendInternalError(response, null, err)
    }
  }

  /** A failure while handling a request, reported with its id when known so agy can match it. */
  private sendInternalError(response: http.ServerResponse, id: unknown, err: unknown): void {
    const identified = typeof id === "string" || typeof id === "number" ? id : null
    const body = JSON.stringify({ jsonrpc: "2.0", id: identified, error: { code: -32603, message: messageOf(err) } })
    if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json" })
    if (!response.writableEnded) response.end(body)
  }

  /**
   * Checks the path, the session's token and the HTTP method. Returns the session id of a POST; anything else is
   * answered here. The token is per session, so the path is read first; nothing past it is touched without the token.
   */
  private routeRequest(request: http.IncomingMessage, response: http.ServerResponse): string | undefined {
    const refuse = (status: number, why: string): undefined => {
      response.writeHead(status, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ error: why }))
      return undefined
    }

    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    const routed = /^\/mcp\/([^/]+)$/.exec(pathname)
    if (!routed) return refuse(404, "Not found")
    let sessionID: string
    try {
      sessionID = decodeURIComponent(routed[1])
    } catch {
      // A malformed escape (`%E0%A4%A`) is the caller's mistake, not the relay's.
      return refuse(400, "Bad session id")
    }

    if (!sameSecret(request.headers.authorization, `Bearer ${this.tokenFor(sessionID)}`)) {
      return refuse(401, "Unauthorized")
    }

    // A GET would be an SSE stream, which the relay does not offer; DELETE is agy closing the session.
    if (request.method === "GET") return refuse(405, "Method not allowed")
    if (request.method === "DELETE") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end("{}")
      return undefined
    }
    if (request.method !== "POST") return refuse(405, "Method not allowed")
    return sessionID
  }

  /** The JSON-RPC message in the body, or `undefined` after answering a body that is not one. */
  private async readMessage(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<Record<string, unknown> | undefined> {
    // Read to the end even when too large (so the 413 reaches agy), but keep nothing past the limit.
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      size += buffer.byteLength
      if (size <= MAX_BODY_BYTES) chunks.push(buffer)
    }
    if (size > MAX_BODY_BYTES) {
      this.sendError(response, 413, -32600, "Request body too large")
      return undefined
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    } catch {
      this.sendError(response, 400, -32700, "Parse error")
      return undefined
    }
    const message = asObject(parsed)
    if (!message || Array.isArray(message)) {
      this.sendError(response, 400, -32600, "Invalid Request")
      return undefined
    }
    return message
  }

  private async handleMessage(
    sessionID: string,
    message: Record<string, unknown>,
    response: http.ServerResponse,
  ): Promise<void> {
    // A notification, or agy's reply to a request the relay never sends (it has `result`/`error`, no `method`):
    // acknowledged, never answered as an unknown method.
    const isReply = message.method === undefined && ("result" in message || "error" in message)
    if (message.id === undefined || message.id === null || isReply) {
      response.writeHead(202)
      response.end()
      return
    }

    const method = String(message.method ?? "")
    if (!KNOWN_METHODS.has(method)) {
      this.sendJsonRpc(response, {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `Method not found: ${method}` },
      })
      return
    }
    let result: unknown
    try {
      result = await this.answer(sessionID, method, asObject(message.params) ?? {}, response)
    } catch (err) {
      this.sendInternalError(response, message.id, err)
      return
    }
    if (!response.writableEnded) {
      this.sendJsonRpc(response, { jsonrpc: "2.0", id: message.id, result })
    }
  }

  /** The result of one of `KNOWN_METHODS`. A `tools/call` is aborted when agy closes the connection. */
  private async answer(
    sessionID: string,
    method: string,
    params: Record<string, unknown>,
    response: http.ServerResponse,
  ): Promise<unknown> {
    if (method === "initialize") {
      return {
        protocolVersion: params.protocolVersion ?? "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      }
    }
    if (method === "tools/list") {
      const tools = this.handlers.getTools(sessionID).map((tool) => ({
        name: tool.name,
        description: stripUnsafeInternalLines(tool.description || "") || `Tool: ${tool.name}`,
        inputSchema: servableSchema(tool.inputSchema),
      }))
      return { tools }
    }
    if (method === "tools/call") {
      const abort = new AbortController()
      const onClose = () => {
        if (!response.writableFinished) abort.abort()
      }
      response.on("close", onClose)
      // agy may already have gone (its close fired while the body was read): then the call is aborted at once.
      if (response.destroyed || response.socket?.destroyed) abort.abort()
      try {
        return await this.handlers.callTool(sessionID, String(params.name ?? ""), params.arguments ?? {}, abort.signal)
      } finally {
        response.off("close", onClose)
      }
    }
    return {} // server/discover, ping
  }

  private sendError(response: http.ServerResponse, status: number, code: number, message: string): void {
    response.writeHead(status, { "Content-Type": "application/json" })
    response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }))
  }

  private sendJsonRpc(response: http.ServerResponse, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8")
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(body.byteLength) })
    response.end(body)
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Compares the Authorization header with the expected one in constant time. */
function sameSecret(given: string | undefined, expected: string): boolean {
  const actual = Buffer.from(given ?? "", "utf8")
  const wanted = Buffer.from(expected, "utf8")
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted)
}

/** Closes gracefully, but never waits longer than `ms` for connections agy no longer tracks (a cap, D21). */
function closeWithin(server: http.Server, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    try {
      server.close(done)
    } catch {
      done()
    }
  })
}

function closeNow(server: http.Server): void {
  try {
    server.closeAllConnections?.()
    server.close()
  } catch {}
}

/**
 * A tool's schema as the relay can serve it. One that cannot be written as JSON (a self-referencing schema) would fail
 * the whole `tools/list`, hiding every tool: that tool alone gets a plain object schema instead, and OpenCode still
 * validates the arguments against its real schema when it runs.
 */
function servableSchema(schema: unknown): Record<string, unknown> {
  try {
    const normalized = normalizeMcpInputSchema(schema)
    JSON.stringify(normalized)
    return normalized
  } catch {
    return { type: "object", properties: {} }
  }
}

function normalizeMcpInputSchema(schema: unknown): Record<string, unknown> {
  const object = asObject(schema)
  if (!object) {
    return { type: "object", properties: {} }
  }
  const copy = { ...object }
  if (!copy.type && copy.properties) {
    copy.type = "object"
  }
  if (copy.type === "object" && !copy.properties) {
    copy.properties = {}
  }
  delete copy.$schema
  return repairForGemini(copy, new WeakMap())
}

/** Keywords holding a map of subschemas, a list of subschemas, or a single subschema. */
const SUBSCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]
const SUBSCHEMA_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"]
const SUBSCHEMA_SINGLE = [
  "additionalProperties",
  "not",
  "contains",
  "if",
  "then",
  "else",
  "unevaluatedProperties",
  "unevaluatedItems",
  "additionalItems",
  "propertyNames",
  "contentSchema",
]

/**
 * agy passes the relay's tool schemas on to the model, and Gemini refuses a tool declaration containing either of
 * two shapes that are valid JSON Schema: an `enum` with an empty string, and a `type: "array"` without a usable
 * `items`. One such tool (from any MCP server the person has) would break every Gemini turn. This repairs just those,
 * at any depth, on a copy:
 * - `enum`: empty strings and duplicates are removed; an `enum` left empty is dropped, and so is a `default` that is
 *   empty or no longer one of the values.
 * - `type: "array"`: missing or empty `items` become `{ type: "string" }`; `items` without a type become
 *   `type: "object"` when they list `properties`, else `type: "string"`.
 * OpenCode still validates the arguments against the tool's own schema when the tool runs.
 */
function repairForGemini(node: Record<string, unknown>, seen: WeakMap<object, Record<string, unknown>>) {
  const finished = seen.get(node)
  if (finished) return finished
  const repaired: Record<string, unknown> = { ...node }
  seen.set(node, repaired)
  const repair = (value: unknown) => {
    const object = asObject(value)
    return object && !Array.isArray(object) ? repairForGemini(object, seen) : value
  }

  for (const key of SUBSCHEMA_MAPS) {
    const map = asObject(repaired[key])
    if (map && !Array.isArray(map)) {
      repaired[key] = Object.fromEntries(Object.entries(map).map(([name, sub]) => [name, repair(sub)]))
    }
  }
  for (const key of SUBSCHEMA_LISTS) {
    if (Array.isArray(repaired[key])) repaired[key] = (repaired[key] as unknown[]).map(repair)
  }
  for (const key of SUBSCHEMA_SINGLE) {
    if (repaired[key] !== undefined) repaired[key] = repair(repaired[key])
  }
  repaired.items = Array.isArray(repaired.items) ? repaired.items.map(repair) : repair(repaired.items)
  if (repaired.items === undefined) delete repaired.items

  if (Array.isArray(repaired.enum)) repairEnum(repaired)
  if (isArrayType(repaired.type)) repaired.items = usableItems(repaired.items)
  return repaired
}

function repairEnum(schema: Record<string, unknown>): void {
  const values = schema.enum as unknown[]
  const kept = values.filter((value, index) => value !== "" && values.indexOf(value) === index)
  if (kept.length !== values.length || schema.default === "") {
    if (schema.default !== undefined && !kept.includes(schema.default)) delete schema.default
  }
  if (kept.length === 0) delete schema.enum
  else schema.enum = kept
}

function isArrayType(type: unknown): boolean {
  return type === "array" || (Array.isArray(type) && type.includes("array"))
}

function usableItems(items: unknown): unknown {
  if (Array.isArray(items)) return items.length > 0 ? items : { type: "string" }
  const object = asObject(items)
  if (!object) return { type: "string" }
  const shaped = ["type", "anyOf", "oneOf", "allOf", "$ref", "enum", "const"].some((key) => object[key] !== undefined)
  if (shaped) return object
  return { ...object, type: asObject(object.properties) ? "object" : "string" }
}
