import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { DEFAULT_MODEL_LIMITS } from "../src/acp/catalog.js"
import { buildModelEntries, makerProviderFor, referenceModelFor } from "../src/index.js"

describe("Provider metadata declared to OpenCode", () => {
  const entry = (over: Record<string, unknown> = {}) => {
    const m = {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      family: "gemini-4-hydrogen",
      defaultAcpModelId: "gemini-4-hydrogen-high",
      variants: [{ id: "low", acpModelId: "gemini-4-hydrogen-low", thoughtLevel: "low" }],
      ...over,
    }
    return buildModelEntries([m as any], "gen-1")[0]
  }

  test("declares no compaction type: OpenCode rejects `native` for AI SDK providers on every request", () => {
    // Compaction is answered by the local hook instead (see localCompactionSummary).
    expect(entry().settings.compaction).toBeUndefined()
    // The cache-busting generation marker must survive alongside it.
    expect(entry().settings.antigravityBridgeGeneration).toBe("gen-1")
  })

  test("declares no temperature control, which ACP cannot honour", () => {
    expect(entry().capabilities.temperature).toBe(false)
    expect(entry().capabilities.tools).toBe(true)
    expect(entry().capabilities.input).toEqual(["text", "image"])
  })

  test("keeps one capabilities object (no duplicated keys)", () => {
    const keys = Object.keys(entry()).filter((k) => k === "capabilities")
    expect(keys).toHaveLength(1)
  })
})

describe("Model metadata from the maker's own OpenCode definition", () => {
  // Real definitions from OpenCode's models.dev data (5 Dec 2026), as the provider editor returns them.
  const neonRates = [{ input: 3, output: 15, cache: { read: 0.15, write: 0 } }]
  const opusRates = [{ input: 4, output: 20, cache: { read: 0.2, write: 5 } }]
  const definitions: Record<string, Record<string, any>> = {
    google: {
      "gemini-4-neon": {
        family: "gemini",
        time: { released: 1794960000000 },
        cost: neonRates,
        limit: { context: 1048576, output: 65536 },
      },
      "gemini-4-carbon": { family: "gemini", cost: [], limit: { context: 1048576, output: 32768 } },
    },
    anthropic: {
      "claude-opus-5-5": {
        family: "claude-opus",
        time: { released: 1790035200000 },
        cost: opusRates,
        limit: { context: 1000000, output: 128000 },
      },
      // Same API model id, different catalogue id and twice the rate: must never be picked for claude-opus-5-5.
      "claude-opus-5-5-fast": { family: "claude-opus", cost: [{ input: 8, output: 40 }], limit: {} },
      // A different, older model whose id is a prefix of the one above.
      "claude-opus-5": { family: "claude-opus", cost: [{ input: 5, output: 25 }], limit: {} },
    },
    // A reseller listing the same model under a prefixed id at other rates: never consulted.
    openrouter: { "google/gemini-4-neon": { cost: [{ input: 9, output: 99 }], limit: { context: 1, output: 1 } } },
  }
  // Provider records shaped like the editor's `list()`, and the same lookup the provider transform does.
  const recordsFrom = (defs: Record<string, Record<string, any>>) =>
    Object.entries(defs).map(([id, models]) => ({ provider: { id }, models: new Map(Object.entries(models)) }))
  const sources = recordsFrom(definitions)
  const reference = (modelId: string) => referenceModelFor(modelId, sources)
  const model = (id: string) => ({ id, name: id, family: id, variants: [], defaultAcpModelId: id })
  const entryFor = (id: string) => buildModelEntries([model(id) as any], "gen-1", reference)[0]

  test("each agy model's maker is the provider whose definition describes it", () => {
    expect(makerProviderFor("gemini-4-neon")).toBe("google")
    expect(makerProviderFor("claude-sonnet-5-5")).toBe("anthropic")
    expect(makerProviderFor("gemini-pro-orchestrator")).toBe("google")
    expect(makerProviderFor("some-future-model")).toBeUndefined()
  })

  test("limits, rates, family and release date come from the maker's definition", () => {
    const neon = entryFor("gemini-4-neon")
    expect(neon.limit).toEqual({ context: 1048576, output: 65536 })
    expect(neon.cost).toEqual(neonRates)
    expect(neon.family).toBe("gemini")
    expect(neon.time).toEqual({ released: 1794960000000 })
    const opus = entryFor("claude-opus-5-5")
    expect(opus.limit).toEqual({ context: 1000000, output: 128000 })
    expect(opus.cost).toEqual(opusRates)
    expect(opus.family).toBe("claude-opus")
  })

  test("exact ids only: a Fast variant, an older prefix model or a reseller copy never leak in", () => {
    expect(entryFor("claude-opus-5-5").cost).toEqual(opusRates)
    expect(entryFor("gemini-4-neon").cost).toEqual(neonRates)
  })

  test("models really differing in output limit keep their own", () => {
    expect(entryFor("gemini-4-carbon").limit.output).toBe(32768)
    expect(entryFor("gemini-4-neon").limit.output).toBe(65536)
  })

  test("name, variants and capabilities stay agy's own", () => {
    const m = { ...model("gemini-4-neon"), name: "Gemini 4 Neon (agy)", variants: [{ id: "high" }] }
    const entry = buildModelEntries([m as any], "gen-1", reference)[0]
    expect(entry.name).toBe("Gemini 4 Neon (agy)")
    expect(entry.variants).toEqual([{ id: "high" }])
    // agy takes text and images only: a PDF sent as an embedded resource never reaches the model (live check).
    expect(entry.capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"], temperature: false })
  })

  test("no definition: documented default limits, unknown rates, agy's own family", () => {
    const orchestrator = entryFor("gemini-pro-orchestrator")
    expect(orchestrator.limit).toEqual(DEFAULT_MODEL_LIMITS)
    expect(orchestrator.cost).toEqual([])
    expect(orchestrator.family).toBe("gemini-pro-orchestrator")
    expect(orchestrator.time).toEqual({ released: 0 })
    expect(buildModelEntries([model("x") as any], "gen-1")[0].limit).toEqual(DEFAULT_MODEL_LIMITS)
  })

  test("a definition missing one side keeps the default for that side, and empty rates stay unknown", () => {
    const entry = buildModelEntries([model("gemini-4-carbon") as any], "gen-1", () => ({
      limit: { context: 2000000 },
      cost: [],
    }))[0]
    expect(entry.limit).toEqual({ context: 2000000, output: DEFAULT_MODEL_LIMITS.output })
    expect(entry.cost).toEqual([])
  })

  test("a model from a maker not known here takes the exact id's definition when every listing agrees", () => {
    const same = { family: "gpt-oss", cost: [{ input: 0.1, output: 0.5 }], limit: { context: 131072, output: 32768 } }
    const srcs = recordsFrom({ openai: { "gpt-oss-120b": same }, groq: { "gpt-oss-120b": { ...same } } })
    expect(referenceModelFor("gpt-oss-120b", srcs)?.family).toBe("gpt-oss")
    const entry = buildModelEntries([model("gpt-oss-120b") as any], "gen-1", (id) => referenceModelFor(id, srcs))[0]
    expect(entry.limit).toEqual({ context: 131072, output: 32768 })
  })

  test("listings that disagree leave the model unknown instead of guessing", () => {
    const srcs = recordsFrom({
      a: { "gpt-oss-120b": { cost: [{ input: 0.1, output: 0.5 }], limit: { context: 131072, output: 32768 } } },
      b: { "gpt-oss-120b": { cost: [{ input: 0.2, output: 0.9 }], limit: { context: 131072, output: 32768 } } },
    })
    expect(referenceModelFor("gpt-oss-120b", srcs)).toBeUndefined()
  })

  test("a known maker that does not list the model yet falls back to agreeing listings elsewhere", () => {
    const def = { family: "gemini", cost: [{ input: 5, output: 25 }], limit: { context: 2097152, output: 65536 } }
    const srcs = recordsFrom({ google: {}, someone: { "gemini-5-pro": def } })
    expect(referenceModelFor("gemini-5-pro", srcs)).toEqual(def)
  })

  test("Antigravity's own entries are never their own reference", () => {
    const srcs = recordsFrom({ antigravity: { "gpt-oss-120b": { limit: { context: 1, output: 1 } } } })
    expect(referenceModelFor("gpt-oss-120b", srcs)).toBeUndefined()
  })

  test("a changed definition changes the entry (nothing frozen at load)", () => {
    const before = buildModelEntries([model("gemini-4-neon") as any], "gen-1", () => ({ limit: { output: 65536 } }))
    const after = buildModelEntries([model("gemini-4-neon") as any], "gen-1", () => ({ limit: { output: 131072 } }))
    expect(before[0].limit.output).toBe(65536)
    expect(after[0].limit.output).toBe(131072)
  })
})

describe("official provider under the same id", () => {
  test("the server part steps aside for a foreign provider, and only for a foreign one", async () => {
    const { shouldDeferToExisting, PROVIDER_PACKAGE } = await import("../src/conflict.js")
    expect(shouldDeferToExisting(undefined)).toBe(false)
    expect(shouldDeferToExisting({ provider: { package: PROVIDER_PACKAGE } })).toBe(false)
    expect(shouldDeferToExisting({ provider: { package: "@opencode/antigravity" } })).toBe(true)
    expect(shouldDeferToExisting({ provider: {} })).toBe(true)
    expect(shouldDeferToExisting({})).toBe(true)
  })

  test("the model entries and the provider share the one package constant", async () => {
    const { PROVIDER_PACKAGE } = await import("../src/conflict.js")
    expect(fs.readFileSync(path.join(import.meta.dir, "..", "src", "index.ts"), "utf8")).not.toContain(
      '"aisdk:opencode-agy-agent"',
    )
    expect(PROVIDER_PACKAGE).toBe("aisdk:opencode-agy-agent")
  })

  test("a foreign provider is detected by id and package; ours or none is not a conflict", async () => {
    const { hasForeignProvider, PROVIDER_PACKAGE } = await import("../src/conflict.js")
    expect(hasForeignProvider(undefined, "antigravity")).toBe(false)
    expect(hasForeignProvider([], "antigravity")).toBe(false)
    expect(hasForeignProvider([{ id: "antigravity", package: PROVIDER_PACKAGE }], "antigravity")).toBe(false)
    expect(hasForeignProvider([{ id: "anthropic", package: "x" }], "antigravity")).toBe(false)
    expect(hasForeignProvider([{ id: "antigravity", package: "@opencode/antigravity" }], "antigravity")).toBe(true)
  })

  function deps(over: Partial<Record<string, any>> = {}) {
    const state = { notified: false, toasts: [] as any[] }
    const d: any = {
      providerID: "antigravity",
      list: async () => [{ id: "antigravity", package: "@opencode/antigravity" }],
      alreadyNotified: () => state.notified,
      markNotified: async () => {
        state.notified = true
      },
      toast: (t: any) => {
        state.toasts.push(t)
      },
      ...over,
    }
    return { d, state }
  }

  test("the TUI shows one warning toast for a conflict, then never again", async () => {
    const { runConflictCheck, CONFLICT_MESSAGE } = await import("../src/conflict.js")
    const { d, state } = deps()
    expect(await runConflictCheck(d)).toBe("notified")
    expect(state.toasts).toHaveLength(1)
    expect(state.toasts[0]).toMatchObject({ title: "Antigravity", message: CONFLICT_MESSAGE, variant: "warning" })
    expect(await runConflictCheck(d)).toBe("already-notified")
    expect(state.toasts).toHaveLength(1)
  })

  test("no toast without a conflict, and a failing check never throws", async () => {
    const { runConflictCheck, PROVIDER_PACKAGE } = await import("../src/conflict.js")
    const a = deps({ list: async () => [{ id: "antigravity", package: PROVIDER_PACKAGE }] })
    expect(await runConflictCheck(a.d)).toBe("no-conflict")
    expect(a.state.toasts).toHaveLength(0)
    const b = deps({
      list: async () => {
        throw new Error("offline")
      },
    })
    expect(await runConflictCheck(b.d)).toBe("no-conflict")
    expect(b.state.toasts).toHaveLength(0)
  })

  test("the TUI part only reads providers and shows a toast", () => {
    const code = fs
      .readFileSync(path.join(import.meta.dir, "..", "src", "tui.ts"), "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n")
    expect(/client\.|\.rpc\(|persistentPty|keymap|integration\./.test(code)).toBe(false)
  })
})
