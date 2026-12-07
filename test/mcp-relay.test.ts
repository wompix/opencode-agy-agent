import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { McpRelayServer } from "../src/mcp-relay.js"
import { UNSAFE_INTERNAL_SIGNATURE } from "../src/prompt/history.js"

const NOT_STARTED = /McpRelayServer has not started/
const SESSION_URL = /^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/

function makeRelay(
  options: { tools?: any[]; callTool?: (sessionID: string, name: string, args: unknown) => Promise<any> } = {},
) {
  return new McpRelayServer({
    getTools: () => options.tools ?? [],
    callTool: options.callTool ?? (async () => ({ content: [{ type: "text", text: "ok" }] })),
  })
}

const authorized = (relay: McpRelayServer, sessionID = "s1") => ({
  Authorization: `Bearer ${relay.tokenFor(sessionID)}`,
})

function rpcBody(id: number, method: string, params?: unknown) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })
}

async function listTools(relay: McpRelayServer) {
  const res = await fetch(relay.urlForSession("s1"), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authorized(relay) },
    body: rpcBody(1, "tools/list", {}),
  })
  return { status: res.status, tools: ((await res.json()) as any).result.tools as any[] }
}

describe("relay conn lifecycle", () => {
  test("hands out no session url before it has started", () => {
    expect(() => makeRelay().urlForSession("s1")).toThrow(NOT_STARTED)
  })

  test("serves a loopback url per session once started, and none after it stops", async () => {
    const relay = makeRelay()
    await relay.start()
    expect(relay.urlForSession("s1")).toMatch(SESSION_URL)
    expect(relay.tokenFor("s1").length).toBeGreaterThan(0)

    await relay.stop()
    expect(() => relay.urlForSession("s1")).toThrow(NOT_STARTED)
  })

  test("can start again after it was stopped", async () => {
    const relay = makeRelay()
    await relay.start()
    await relay.stop()

    await relay.start()
    try {
      expect(relay.urlForSession("s1")).toMatch(SESSION_URL)
      expect((await listTools(relay)).status).toBe(200)
    } finally {
      await relay.stop()
    }
  })

  test("ends up stopped when start and stop race", async () => {
    const relay = makeRelay()
    await relay.start()
    await relay.stop()

    await Promise.allSettled([relay.start(), relay.stop()])
    expect(() => relay.urlForSession("s1")).toThrow(NOT_STARTED)
  })

  test("refuses a request without the token", async () => {
    const relay = makeRelay()
    await relay.start()
    try {
      const res = await fetch(relay.urlForSession("s1"), { method: "POST", body: "{}" })
      expect(res.status).toBe(401)
    } finally {
      await relay.stop()
    }
  })

  test("scrubs internal lines from tool descriptions in tools/list", async () => {
    const relay = makeRelay({
      tools: [
        {
          name: "mcp_oc_execute",
          description: "Run JS code.\ntools.opencode.session_move({})\nSafe tool line.",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
    })
    await relay.start()
    try {
      const { status, tools } = await listTools(relay)
      expect(status).toBe(200)
      expect(tools).toHaveLength(1)
      expect(UNSAFE_INTERNAL_SIGNATURE.test(tools[0].description)).toBe(false)
      expect(tools[0].description).toContain("Safe tool line.")
    } finally {
      await relay.stop()
    }
  })
})

describe("relay HTTP routing and JSON-RPC handling", () => {
  const calls: Array<{ sessionID: string; name: string; args: unknown }> = []
  const relay = makeRelay({
    tools: [{ name: "mcp_oc_execute", description: "", inputSchema: { properties: {}, $schema: "x" } }],
    callTool: async (sessionID, name, args) => {
      calls.push({ sessionID, name, args })
      return { content: [{ type: "text", text: "done" }] }
    },
  })
  const send = (body: string, path = "/mcp/s%201", method = "POST", auth = true) =>
    fetch(`${relay.urlForSession("x").replace(/\/mcp\/x$/, "")}${path}`, {
      method,
      headers: auth ? authorized(relay, decodeURIComponent(path.replace(/^\/mcp\//, ""))) : {},
      ...(method === "POST" ? { body } : {}),
    })
  const rpc = async (body: string) => {
    const res = await send(body)
    return { status: res.status, json: (await res.json()) as any }
  }

  beforeAll(() => relay.start())
  afterAll(() => relay.stop())

  test.each([
    { name: "a missing token is unauthorized", path: "/mcp/s1", method: "POST", auth: false, expected: 401 },
    { name: "an unknown path is not found", path: "/other", method: "POST", auth: true, expected: 404 },
    { name: "DELETE ends the session quietly", path: "/mcp/s1", method: "DELETE", auth: true, expected: 200 },
    { name: "GET is not allowed", path: "/mcp/s1", method: "GET", auth: true, expected: 405 },
    { name: "PUT is not allowed", path: "/mcp/s1", method: "PUT", auth: true, expected: 405 },
  ])("$name", async ({ path, method, auth, expected }) => {
    expect((await send("{}", path, method, auth)).status).toBe(expected)
  })

  test("a notification is accepted without a reply body", async () => {
    const res = await send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
    expect(res.status).toBe(202)
    expect(await res.text()).toBe("")
  })

  test.each([
    { name: "malformed JSON is a parse error", body: "{not json", code: -32700 },
    { name: "null is an invalid request", body: "null", code: -32600 },
    { name: "a number is an invalid request", body: "42", code: -32600 },
    { name: "an empty array is an invalid request", body: "[]", code: -32600 },
  ])("$name", async ({ body, code }) => {
    const res = await send(body)
    expect(res.status).toBe(400)
    expect(((await res.json()) as any).error.code).toBe(code)
  })

  test.each([
    {
      name: "an unknown method is reported as not found",
      body: rpcBody(7, "nope"),
      expected: { jsonrpc: "2.0", id: 7, error: { code: -32601, message: "Method not found: nope" } },
    },
    {
      name: "ping answers with an empty result",
      body: rpcBody(1, "ping"),
      expected: { jsonrpc: "2.0", id: 1, result: {} },
    },
    {
      name: "server/discover answers with an empty result",
      body: rpcBody(1, "server/discover"),
      expected: { jsonrpc: "2.0", id: 1, result: {} },
    },
    {
      name: "tools/list repairs the schema and fills in a description",
      body: rpcBody(4, "tools/list"),
      expected: {
        jsonrpc: "2.0",
        id: 4,
        result: {
          tools: [
            {
              name: "mcp_oc_execute",
              description: "Tool: mcp_oc_execute",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      },
    },
    {
      name: "tools/call returns the tool's result",
      body: rpcBody(5, "tools/call", { name: "mcp_oc_execute" }),
      expected: { jsonrpc: "2.0", id: 5, result: { content: [{ type: "text", text: "done" }] } },
    },
  ])("$name", async ({ body, expected }) => {
    const { status, json } = await rpc(body)
    expect(status).toBe(200)
    expect(json).toEqual(expected)
  })

  test.each([
    {
      name: "initialize echoes the protocol version the client asks for",
      body: rpcBody(2, "initialize", { protocolVersion: "2099-01-01" }),
      expected: { protocolVersion: "2099-01-01", serverInfo: { name: "opencode-relay" } },
    },
    {
      name: "initialize falls back to protocol 2025-03-26",
      body: rpcBody(3, "initialize"),
      expected: { protocolVersion: "2025-03-26" },
    },
  ])("$name", async ({ body, expected }) => {
    const { status, json } = await rpc(body)
    expect(status).toBe(200)
    expect(json.result).toMatchObject(expected)
  })

  test("tools/call forwards the url-decoded session id and defaults arguments to {}", async () => {
    await rpc(rpcBody(5, "tools/call", { name: "mcp_oc_execute" }))
    expect(calls.at(-1)).toEqual({ sessionID: "s 1", name: "mcp_oc_execute", args: {} })
  })
})

describe("relay error replies and limits", () => {
  const relay = makeRelay({
    callTool: async () => {
      throw new Error("tool exploded")
    },
  })
  const post = (body: string, headers: Record<string, string> = authorized(relay)) =>
    fetch(relay.urlForSession("s1"), { method: "POST", headers, body })

  beforeAll(() => relay.start())
  afterAll(() => relay.stop())

  test("a failing tool call reports its request id, so agy can match the error", async () => {
    const res = await post(rpcBody(42, "tools/call", { name: "x" }))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 42, error: { code: -32603, message: "tool exploded" } })
  })

  test("a body over 16 MB is refused with 413", async () => {
    const res = await post("x".repeat(16 * 1024 * 1024 + 1))
    expect(res.status).toBe(413)
    expect(((await res.json()) as any).error.code).toBe(-32600)
  })

  test("a wrong token of the right length is refused", async () => {
    const res = await post("{}", { Authorization: `Bearer ${"0".repeat(relay.tokenFor("s1").length)}` })
    expect(res.status).toBe(401)
  })

  test("one session's token does not open another session's tools", async () => {
    const res = await post(rpcBody(1, "tools/list", {}), authorized(relay, "s2"))
    expect(res.status).toBe(401)
  })

  test("each session has its own token, stable for the relay's lifetime", () => {
    expect(relay.tokenFor("s1")).not.toBe(relay.tokenFor("s2"))
    expect(relay.tokenFor("s1")).toBe(relay.tokenFor("s1"))
    expect(makeRelay().tokenFor("s1")).not.toBe(relay.tokenFor("s1"))
  })
})

describe("tool schemas Gemini would refuse are repaired in tools/list", () => {
  const listSchema = async (inputSchema: Record<string, unknown>) => {
    const relay = makeRelay({ tools: [{ name: "t", description: "d", inputSchema }] })
    await relay.start()
    try {
      return (await listTools(relay)).tools[0].inputSchema
    } finally {
      await relay.stop()
    }
  }

  test("an enum with an empty string loses it, and a default that pointed at it", async () => {
    const schema = await listSchema({
      type: "object",
      properties: { kind: { type: "string", enum: ["", "full", "brief", "full"], default: "" } },
    })
    expect(schema.properties.kind).toEqual({ type: "string", enum: ["full", "brief"] })
  })

  test("an enum left empty is dropped with its default; a valid default stays", async () => {
    const schema = await listSchema({
      type: "object",
      properties: {
        empty: { type: "string", enum: [""], default: "" },
        kept: { type: "string", enum: ["a", "", "b"], default: "b" },
      },
    })
    expect(schema.properties).toEqual({
      empty: { type: "string" },
      kept: { type: "string", enum: ["a", "b"], default: "b" },
    })
  })

  test("arrays get usable items", async () => {
    const schema = await listSchema({
      type: "object",
      properties: {
        missing: { type: "array" },
        empty: { type: "array", items: [] },
        untyped: { type: "array", items: { description: "a name" } },
        objects: { type: "array", items: { properties: { id: { type: "string" } } } },
        nullable: { type: ["array", "null"] },
        typed: { type: "array", items: { type: "integer" } },
      },
    })
    const items = Object.fromEntries(Object.entries<any>(schema.properties).map(([key, value]) => [key, value.items]))
    expect(items).toEqual({
      missing: { type: "string" },
      empty: { type: "string" },
      untyped: { description: "a name", type: "string" },
      objects: { properties: { id: { type: "string" } }, type: "object" },
      nullable: { type: "string" },
      typed: { type: "integer" },
    })
  })

  test("repairs reach nested schemas: items, anyOf, $defs and additionalProperties", async () => {
    const schema = await listSchema({
      type: "object",
      properties: {
        list: { type: "array", items: { type: "object", properties: { tags: { type: "array" } } } },
        either: { anyOf: [{ type: "string", enum: ["", "x"] }, { type: "array" }] },
      },
      additionalProperties: { type: "array" },
      $defs: { mode: { type: "string", enum: [""] } },
    })
    expect({
      tags: schema.properties.list.items.properties.tags.items,
      either: schema.properties.either.anyOf,
      additional: schema.additionalProperties.items,
      mode: schema.$defs.mode,
    }).toEqual({
      tags: { type: "string" },
      either: [
        { type: "string", enum: ["x"] },
        { type: "array", items: { type: "string" } },
      ],
      additional: { type: "string" },
      mode: { type: "string" },
    })
  })

  describe("a schema Gemini accepts", () => {
    const valid = {
      type: "object",
      properties: { code: { type: "string" }, n: { type: "integer", enum: [1, 2] }, xs: { type: "array", items: {} } },
      required: ["code"],
    }

    test("passes through unchanged", async () => {
      const schema = await listSchema(structuredClone(valid))
      expect(schema).toMatchObject(valid)
      expect(Object.keys(schema.properties)).toEqual(["code", "n", "xs"])
    })

    test("is never modified in the tool's own definition", async () => {
      const own = structuredClone(valid)
      await listSchema(own)
      expect(own).toEqual(valid)
    })
  })
})

describe("one tool with a self-referencing schema", () => {
  test("gets a plain object schema, and every other tool is still listed", async () => {
    const node: any = { type: "object", properties: {} }
    node.properties.child = node
    const relay = makeRelay({
      tools: [
        { name: "tree", description: "recursive", inputSchema: node },
        {
          name: "webfetch",
          description: "fetch",
          inputSchema: { type: "object", properties: { url: { type: "string" } } },
        },
      ],
    })
    await relay.start()
    try {
      const { status, tools } = await listTools(relay)
      expect(status).toBe(200)
      expect(tools.map((t) => t.name)).toEqual(["tree", "webfetch"])
      expect(tools[0].inputSchema).toEqual({ type: "object", properties: {} })
      expect(tools[1].inputSchema.properties.url).toEqual({ type: "string" })
    } finally {
      await relay.stop()
    }
  })
})

describe("requests the relay used to answer wrongly", () => {
  const post = (relay: McpRelayServer, url: string, body: string) =>
    fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...authorized(relay) }, body })

  test("a malformed session path is a 400, not an internal error", async () => {
    const relay = makeRelay()
    await relay.start()
    try {
      const url = relay.urlForSession("s1").replace(/s1$/, "%E0%A4%A")
      expect((await post(relay, url, rpcBody(1, "tools/list", {}))).status).toBe(400)
    } finally {
      await relay.stop()
    }
  })

  test("agy's reply to a request (result, no method) is acknowledged, not answered as an unknown method", async () => {
    const relay = makeRelay()
    await relay.start()
    try {
      const res = await post(relay, relay.urlForSession("s1"), JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} }))
      expect(res.status).toBe(202)
    } finally {
      await relay.stop()
    }
  })

  test("an array nested under unevaluatedProperties gets usable items too", async () => {
    let schema: any
    const relay = makeRelay({
      tools: [
        {
          name: "t",
          description: "d",
          inputSchema: { type: "object", unevaluatedProperties: { type: "array" } },
        },
      ],
    })
    await relay.start()
    try {
      schema = (await listTools(relay)).tools[0].inputSchema
    } finally {
      await relay.stop()
    }
    expect(schema.unevaluatedProperties.items).toEqual({ type: "string" })
  })
})
