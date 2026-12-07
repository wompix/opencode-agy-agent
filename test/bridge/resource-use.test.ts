import { afterEach, describe, expect, test } from "bun:test"
import type { AcpDiscoveredModel, AcpSessionUpdate } from "../../src/acp/protocol.js"
import { ModelCatalogStore, resetCatalogStateForTests } from "../../src/bridge/catalog-store.js"
import { onNativeToolUpdate } from "../../src/bridge/native-tools.js"
import { finishUnconfirmedNativeTools, newTurn } from "../../src/bridge/stream.js"
import { acpToolsSignatureFor, buildDescriptors, relayedToolsSignature } from "../../src/bridge/tools.js"

afterEach(() => resetCatalogStateForTests())

const NEON: AcpDiscoveredModel = {
  id: "gemini-4-neon",
  name: "gemini-4-neon",
  variants: [],
  defaultAcpModelId: "gemini-4-neon",
}
const CATALOG_KEY = "opencode-agy-agent:model-catalog:v1"
const HOUR = 60 * 60 * 1000

function store(updatedAt: number) {
  const writes: unknown[] = []
  const data: Record<string, unknown> = { [CATALOG_KEY]: { version: 2, updatedAt, models: [NEON] } }
  const catalog = new ModelCatalogStore({
    defaultCwd: "/tmp",
    storage: {
      get: async (key) => data[key],
      set: async (key, value) => {
        writes.push(value)
        data[key] = value
      },
      remove: async (key) => delete data[key],
    },
    discover: async () => [NEON],
    isBlocked: async () => false,
    onTierChanged: () => {},
    onModelsChanged: () => {},
  })
  return { catalog, writes }
}

const liveResult = (ids: string[]) => ({
  sessionId: "s1",
  models: { availableModels: ids.map((modelId) => ({ modelId, name: modelId })) },
})

describe("a live session that confirms the catalogue spares a discovery process", () => {
  test("a matching full model list makes a stale catalogue fresh and writes it back once", async () => {
    const { catalog, writes } = store(Date.now() - 7 * HOUR)
    expect((await catalog.loadCached()).stale).toBe(true)
    catalog.adoptLive(liveResult(["gemini-4-neon"]) as any)
    expect(catalog.refreshDue()).toBe(false)
    expect(writes).toHaveLength(1)
    // Confirmed again soon after: nothing more is written.
    catalog.adoptLive(liveResult(["gemini-4-neon"]) as any)
    await Promise.resolve()
    expect(writes).toHaveLength(1)
  })

  test("a result with config options only does not count as a confirmation", async () => {
    const { catalog } = store(Date.now() - 7 * HOUR)
    await catalog.loadCached()
    catalog.adoptLive({ sessionId: "s1", configOptions: [] } as any)
    expect(catalog.refreshDue()).toBe(true)
  })
})

describe("finished native tool calls do not keep their input for the rest of the turn", () => {
  const call = (id: string, content: string): AcpSessionUpdate =>
    ({
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "write_to_file",
      kind: "edit",
      rawInput: { TargetFile: "/tmp/a", CodeContent: content },
    }) as AcpSessionUpdate

  test("a completed call's text is dropped; an open one stays findable", () => {
    const turn = newTurn()
    onNativeToolUpdate(turn, call("c1", "x".repeat(10_000)), () => {})
    onNativeToolUpdate(turn, call("c2", "still open"), () => {})
    onNativeToolUpdate(
      turn,
      { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" } as AcpSessionUpdate,
      () => {},
    )
    expect(turn.toolTexts?.has("c1")).toBe(false)
    expect(turn.toolTexts?.get("c2")).toContain("still open")
    finishUnconfirmedNativeTools(turn)
    expect(turn.toolTexts?.size).toBe(0)
  })
})

describe("the relayed tool fingerprint is computed once per snapshot", () => {
  test("the cached fingerprint equals the computed one", () => {
    const { mcpDescriptors } = buildDescriptors(
      { webfetch: { description: "Fetch", input: { type: "object" } } },
      false,
    )
    const computed = acpToolsSignatureFor({ contextSnapshot: { mcpDescriptors } } as any)
    const cached = acpToolsSignatureFor({
      contextSnapshot: { mcpDescriptors, relayedSignature: relayedToolsSignature(mcpDescriptors) },
    } as any)
    expect(cached).toBe(computed)
  })
})
