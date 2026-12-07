import { afterEach, describe, expect, test } from "bun:test"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

/**
 * The real relay, reached exactly as agy reaches it: with the URL and headers the plugin hands agy in
 * `session/new` (ACP `mcpServers`), which agy sends back on every MCP request.
 */
function rig() {
  const procs: any[] = []
  const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
    createProc: () => {
      const proc = fakeAcpProcess()
      procs.push(proc)
      return proc
    },
  })
  const tools = { execute: { description: "Run JS", input: { type: "object", properties: {} } } }
  const start = async (sessionID: string) => {
    bridge.updateContextSnapshot(sessionID, { systemText: "", agent: "build", tools: tools as any })
    await runTurn(bridge, "gemini-4-neon", sessionID, "hi")
    const params = procs.at(-1)._state.sessionParams.at(-1)
    const [server] = params.mcpServers
    const headers = Object.fromEntries(server.headers.map((h: any) => [h.name, h.value]))
    return { url: server.url as string, headers: headers as Record<string, string> }
  }
  const listTools = (url: string, headers: Record<string, string>) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
  return { bridge, start, listTools }
}

describe("each conversation's relay token, as agy receives it", () => {
  test("the URL and headers agy is given open that conversation's tools", async () => {
    const t = rig()
    const a = await t.start("conv-a")
    const res = await t.listTools(a.url, a.headers)
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).result.tools.map((tool: any) => tool.name)).toEqual(["execute"])
    await t.bridge.disposeAll()
  })

  test("one conversation's headers do not open another conversation's URL", async () => {
    const t = rig()
    const a = await t.start("conv-a")
    const b = await t.start("conv-b")
    expect(a.headers.Authorization).not.toBe(b.headers.Authorization)
    expect((await t.listTools(b.url, a.headers)).status).toBe(401)
    expect((await t.listTools(a.url, b.headers)).status).toBe(401)
    expect((await t.listTools(b.url, b.headers)).status).toBe(200)
    await t.bridge.disposeAll()
  })

  test("the token is stable within a plugin load (a resume presents the same one) and new in the next load", async () => {
    const t = rig()
    const first = await t.start("conv-a")
    expect((t.bridge as any).mcpRelay.authHeaders("conv-a")).toEqual([
      { name: "Authorization", value: first.headers.Authorization },
    ])
    await t.bridge.disposeAll()
    const again = rig()
    const second = await again.start("conv-a")
    expect(second.headers.Authorization).not.toBe(first.headers.Authorization)
    expect((await again.listTools(second.url, second.headers)).status).toBe(200)
    expect((await again.listTools(second.url, first.headers)).status).toBe(401)
    await again.bridge.disposeAll()
  })
})
