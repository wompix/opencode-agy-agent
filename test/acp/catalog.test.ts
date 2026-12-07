import { describe, expect, test } from "bun:test"
import { applyConfigOptions, buildModelCatalog, FALLBACK_MODELS, resolveAcpModelTarget } from "../../src/acp/catalog.js"

describe("Model catalog & family visibility", () => {
  test("FALLBACK_MODELS keeps distinct families with only valid (model, variant) targets", () => {
    // The exact list is a moving target (`agy` adds/renames models per plan), so
    // assert the invariants the fallback must hold rather than a fixed count.
    const families = new Set<string>()
    for (const m of FALLBACK_MODELS) {
      expect(m.name).not.toContain("(ACP)")
      expect(m.family).toBe(m.id)
      expect(families.has(m.family!)).toBe(false)
      families.add(m.family!)
      // Two shapes are valid: a single-target model (no variants, the default
      // target stands alone), or a model whose variants include its default.
      if (m.variants.length === 0) {
        expect(m.defaultAcpModelId).toBe(m.id)
      } else {
        expect(m.variants.some((v) => v.acpModelId === m.defaultAcpModelId)).toBe(true)
      }
      for (const v of m.variants) {
        expect(v.acpModelId).not.toBe("")
        expect(v.id).not.toBe("")
      }
    }
    expect(families.size).toBe(FALLBACK_MODELS.length)
  })

  test("FALLBACK_MODELS covers the models `agy models` reports on a paid plan", () => {
    // Taken from a live `agy models` run; guards against the fallback silently
    // going stale while discovery is unavailable (first start, agy on PATH).
    const liveIds = [
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "gemini-4-neon-medium",
      "gemini-4-neon-low",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-high",
      "gemini-4-carbon-low",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-argon",
      "claude-opus-5-5-low",
      "claude-opus-5-5-medium",
      "claude-opus-5-5-high",
      "claude-sonnet-5-5-low",
      "claude-sonnet-5-5-medium",
      "claude-sonnet-5-5-high",
    ]
    const fallbackTargets = new Set<string>()
    for (const m of FALLBACK_MODELS) {
      if (m.variants.length === 0) fallbackTargets.add(m.defaultAcpModelId)
      for (const v of m.variants) fallbackTargets.add(v.acpModelId)
    }
    const missing = liveIds.filter((id) => !fallbackTargets.has(id))
    expect(missing).toEqual([])
  })

  test("FALLBACK_MODELS keeps the orchestrator display names in sync with agy", () => {
    const nameOf = (id: string) => FALLBACK_MODELS.find((m) => m.id === id)?.name
    expect(nameOf("gemini-pro-orchestrator-neon")).toBe("Orchestrator (Neon)")
    expect(nameOf("gemini-pro-orchestrator")).toBe("Orchestrator (Carbon)")
    expect(nameOf("gemini-pro-orchestrator-argon")).toBe("Orchestrator (Argon)")
    // Display names must stay unique so the picker never shows two identical rows.
    const allNames = FALLBACK_MODELS.map((m) => m.name)
    expect(new Set(allNames).size).toBe(allNames.length)
  })

  // A discovery payload as agy reports it: offered models, the base model options and any extra config options.
  const discovered = (offered: Array<[string, string]>, options: Array<{ id: string; options: any[] }>) =>
    buildModelCatalog({
      models: { availableModels: offered.map(([modelId, name]) => ({ modelId, name })) },
      configOptions: options,
    })

  test("buildModelCatalog strips the (ACP) suffix from display names", () => {
    const [model] = discovered(
      [["gpt-oss-120b-medium", "GPT-OSS 120B (Medium) (ACP)"]],
      [{ id: "model", options: [{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }] }],
    )
    expect(model.name).toBe("GPT-OSS 120B (Medium)")
    expect(model.family).toBe("gpt-oss-120b-medium")
  })

  test("buildModelCatalog discovers extra variant suffixes and standalone models", () => {
    const [neon, carbon, ...rest] = discovered(
      [
        ["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
        ["gemini-4-neon-minimal", "Gemini 4 Neon (Minimal)"],
        ["gemini-4-carbon", "Gemini 4 Carbon"],
      ],
      [
        { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
      ],
    )
    expect(rest).toHaveLength(0)
    expect(neon.variants.map((v) => v.id)).toEqual(["low", "minimal"])
    expect(neon.family).toBe("gemini-4-neon")
    expect(carbon.id).toBe("gemini-4-carbon")
    expect(carbon.family).toBe("gemini-4-carbon")
  })

  test("an empty thought_level list means no known levels: variants then follow the order agy listed them", () => {
    const [neon] = discovered(
      [
        ["gemini-4-neon-high", "High"],
        ["gemini-4-neon-low", "Low"],
      ],
      [
        { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", options: [] },
      ],
    )
    expect(neon.variants.map((v) => v.id)).toEqual(["high", "low"])
  })

  test("a base option without a name takes its id as the name", () => {
    const [bare, nulled] = discovered(
      [],
      [{ id: "model", options: [{ value: "bare" }, { value: "nulled", name: null }] }],
    )
    expect(bare.name).toBe("bare")
    expect(nulled.name).toBe("nulled")
  })

  test("the default target is the base when listed, else medium, else high, else the first variant", () => {
    const defaultsOf = (offered: string[]) =>
      discovered(
        offered.map((id) => [id, id] as [string, string]),
        [{ id: "model", options: [{ value: "m" }] }],
      )[0].defaultAcpModelId
    expect(defaultsOf(["m", "m-low"])).toBe("m")
    expect(defaultsOf(["m-low", "m-high", "m-medium"])).toBe("m-medium")
    expect(defaultsOf(["m-low", "m-high"])).toBe("m-high")
    expect(defaultsOf(["m-low", "m-minimal"])).toBe("m-low")
    expect(defaultsOf([])).toBe("m")
  })

  test("available models that are neither a base nor a variant follow the bases", () => {
    const catalog = discovered(
      [
        ["other", "Other (ACP)"],
        ["m-low", "Low"],
        ["m", "M"],
      ],
      [{ id: "model", options: [{ value: "m" }] }],
    )
    expect(catalog.map((x) => x.id)).toEqual(["m", "other"])
    expect(catalog[1].name).toBe("Other")
  })
})

describe("resolveAcpModelTarget", () => {
  const models = buildModelCatalog({
    models: { availableModels: [{ modelId: "m-low" }, { modelId: "m-high" }] },
    configOptions: [{ id: "model", options: [{ value: "m" }] }],
  })

  test("a known variant is taken as asked", () => {
    expect(resolveAcpModelTarget(models, "m", "low")).toEqual({
      baseModelId: "m",
      acpModelId: "m-low",
      thoughtLevel: "low",
    })
  })

  test("an unknown or missing variant lands on the model's default", () => {
    const expected = { baseModelId: "m", acpModelId: "m-high", thoughtLevel: "high" }
    expect(resolveAcpModelTarget(models, "m", "nope")).toEqual(expected)
    expect(resolveAcpModelTarget(models, "m")).toEqual(expected)
  })

  test("an unknown model gets the suffix spelled out", () => {
    expect(resolveAcpModelTarget(models, "x", "low")).toEqual({
      baseModelId: "x",
      acpModelId: "x-low",
      thoughtLevel: "low",
    })
    expect(resolveAcpModelTarget(models, "x")).toEqual({ baseModelId: "x", acpModelId: "x", thoughtLevel: undefined })
  })
})

describe("config_option_update (variant availability must follow the CLI)", () => {
  const neon = {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    family: "gemini-4-neon",
    defaultAcpModelId: "gemini-4-neon-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-neon-low", thoughtLevel: "low" },
      { id: "high", acpModelId: "gemini-4-neon-high", thoughtLevel: "high" },
    ],
  }
  const orchestrator = {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    family: "gemini-pro-orchestrator-neon",
    defaultAcpModelId: "gemini-pro-orchestrator-neon",
    variants: [],
  }

  test("keeps variants while thought_level is still offered", () => {
    // Effort remains configurable, so the cached variants are still valid and
    // nothing should change (no needless provider reload).
    const next = applyConfigOptions(
      [neon, orchestrator],
      [
        { id: "model", options: [{ value: "gemini-4-neon" }] },
        { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
        { id: "mode", options: [{ value: "default" }] },
      ],
    )
    expect(next).toBeUndefined()
  })

  test("drops variants when thought_level disappears (orchestrator selected)", () => {
    // This is the reported bug: the CLI stops accepting effort for orchestrator
    // models, but the cached catalogue kept offering low/medium/high/xhigh.
    const next = applyConfigOptions(
      [neon, orchestrator],
      [
        { id: "model", options: [{ value: "gemini-pro-orchestrator-neon" }] },
        { id: "mode", options: [{ value: "default" }] },
      ],
    )
    expect(next).toBeDefined()
    expect(next![0].variants).toEqual([])
    // A model that already had no variants is untouched.
    expect(next![1]).toEqual(orchestrator)
  })

  test("keeps the family's default target after the variants are dropped", () => {
    const next = applyConfigOptions([neon], [{ id: "model", options: [] }])
    expect(next![0].defaultAcpModelId).toBe("gemini-4-neon-high")
  })

  test("never rebuilds the model list from a partial payload", () => {
    // config_option_update carries base ids only and no availableModels, so a
    // rebuild would erase every variant. The function must edit, not rebuild.
    const next = applyConfigOptions([neon, orchestrator], [{ id: "model", options: [{ value: "gemini-4-neon" }] }])
    expect(next).toHaveLength(2)
    expect(next!.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-pro-orchestrator-neon"])
  })
})

describe("Config snapshots returned by set_config_option", () => {
  const models = [
    {
      id: "gemini-4-neon",
      name: "Neon",
      family: "gemini-4-neon",
      defaultAcpModelId: "gemini-4-neon-high",
      variants: [{ id: "high", acpModelId: "gemini-4-neon-high", thoughtLevel: "high" }],
    },
  ]

  test("a snapshot without thought_level prunes variants, like the notification does", () => {
    // Both paths carry the same shape, so they must converge on one behaviour:
    // set_config_option returns the new snapshot synchronously, and treating it
    // differently from config_option_update would let the two drift.
    const applied = applyConfigOptions(models as any, [
      { id: "model", options: [{ value: "gemini-4-neon" }] },
      { id: "mode", options: [{ value: "default" }] },
    ])
    expect(applied?.[0].variants).toEqual([])
  })

  test("a snapshot that still offers thought_level is a no-op", () => {
    expect(
      applyConfigOptions(models as any, [
        { id: "model", options: [{ value: "gemini-4-neon" }] },
        { id: "thought_level", options: [{ value: "high" }] },
      ]),
    ).toBeUndefined()
  })
})
