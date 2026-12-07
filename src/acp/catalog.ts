import { AcpProcess } from "./process.js"
import type { AcpConfigOption, AcpDiscoveredModel, AcpSessionResult, ModelLimits } from "./protocol.js"

/**
 * Limits for a model whose maker's OpenCode definition is unavailable (orchestrators, a model models.dev does not
 * know yet). agy reports no limits itself; these match its Gemini 4 family.
 */
export const DEFAULT_MODEL_LIMITS: Required<ModelLimits> = {
  context: 1048576,
  output: 65536,
}

/**
 * Applies a `config_option_update` snapshot to an existing catalogue.
 *
 * `config_option_update` is a full replacement of the session's configurable
 * options, but it is NOT a replacement for the catalogue: it carries only base
 * model ids and no `availableModels`, so rebuilding from it would drop every
 * thinking-level variant. What it does carry reliably is *which option ids still
 * exist* — and that is the useful part. Selecting an orchestrator model removes
 * `thought_level`, so the cached variants were advertising effort levels the CLI
 * no longer accepts.
 *
 * WORKAROUND for an upstream gap, not a fix: `agy acp` should keep offering
 * effort for orchestrator models (or expose a planner/executor surface that
 * makes the absence meaningful). Until it does, pruning is the only way to stop
 * the picker offering values the CLI rejects.
 *   https://github.com/google-antigravity/antigravity-cli/issues/1779
 *   https://github.com/google-antigravity/antigravity-cli/issues/2063
 * If upstream fixes it, `hasThoughtLevel` stays true and this becomes a no-op —
 * nothing here needs undoing.
 *
 * Returns undefined when the update changes nothing, so callers avoid a needless
 * provider reload.
 */
export function applyConfigOptions(
  models: readonly AcpDiscoveredModel[],
  options: ReadonlyArray<{ readonly id?: string; readonly options?: ReadonlyArray<unknown> }>,
): readonly AcpDiscoveredModel[] | undefined {
  const hasThoughtLevel = options.some((o) => o?.id === "thought_level")
  if (hasThoughtLevel) {
    // Effort is still configurable, so the cached variants remain valid.
    return undefined
  }
  // No thinking levels offered at all: drop them so the picker stops offering
  // values the CLI rejects, keeping each family's default target.
  let changed = false
  const next = models.map((m) => {
    if (m.variants.length === 0) return m
    changed = true
    return {
      ...m,
      variants: [],
      defaultAcpModelId:
        m.variants.find((v) => v.acpModelId === m.defaultAcpModelId)?.acpModelId ?? m.defaultAcpModelId,
    }
  })
  return changed ? next : undefined
}

type FallbackSpec = readonly [id: string, name: string, levels: readonly string[], defaultLevel?: string]

const FALLBACK_SPECS: readonly FallbackSpec[] = [
  ["gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"], "high"],
  ["gemini-4-argon", "Gemini 4 Argon", ["low", "medium", "high"], "medium"],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"], "high"],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", []],
  ["gemini-pro-orchestrator-g1-pro", "Orchestrator (Argon, legacy id)", []],
  // `agy models` reports `gemini-pro-orchestrator` as "Orchestrator (Carbon)".
  // Kept alongside `-g1-pro` because the older alias still resolves on some
  // accounts; discovery replaces this list when the CLI reports its own.
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)", []],
  ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)", []],
  ["gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"], "high"],
  ["gemini-3.8-flash", "Gemini 3.8 Flash", ["low", "medium", "high"], "medium"],
  ["claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"], "medium"],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"], "medium"],
  ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)", []],
]

function toFallbackModel([id, name, levels, defaultLevel]: FallbackSpec): AcpDiscoveredModel {
  const variants = levels.map((level) => ({ id: level, acpModelId: `${id}-${level}`, thoughtLevel: level }))
  return {
    id,
    name,
    family: id,
    defaultAcpModelId: defaultLevel ? `${id}-${defaultLevel}` : id,
    variants,
  }
}

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = FALLBACK_SPECS.map(toFallbackModel)

function cleanDisplayName(raw: string | undefined, fallback: string): string {
  return (raw ?? fallback).replace(/\s*\(ACP\)\s*$/i, "").trim() || fallback
}

type ModelVariant = { id: string; acpModelId: string; thoughtLevel?: string }

function standaloneModel(m: { modelId: string; name?: string }): AcpDiscoveredModel {
  return {
    id: m.modelId,
    name: cleanDisplayName(m.name, m.modelId),
    family: m.modelId,
    defaultAcpModelId: m.modelId,
    variants: [],
  }
}

function readConfigValues(
  options: ReadonlyArray<AcpConfigOption>,
  id: string,
): ReadonlyArray<{ value: string; name: string }> | undefined {
  const opt = options.find((c) => c?.id === id)
  if (!Array.isArray(opt?.options)) return undefined
  return opt.options.map((o) => ({ value: String(o.value), name: String(o.name ?? o.value) }))
}

export function buildModelCatalog(sessionResult: AcpSessionResult | undefined): readonly AcpDiscoveredModel[] {
  const availableModels: ReadonlyArray<{ modelId: string; name?: string }> =
    sessionResult?.models?.availableModels ?? []
  const configOptions: ReadonlyArray<AcpConfigOption> = sessionResult?.configOptions ?? []
  const baseModels = readConfigValues(configOptions, "model") ?? []
  const thoughtOrder = readConfigValues(configOptions, "thought_level")?.map((o) => o.value) ?? [
    "low",
    "medium",
    "high",
    "xhigh",
  ]

  if (baseModels.length === 0 && availableModels.length === 0) return FALLBACK_MODELS
  if (baseModels.length === 0) return availableModels.map(standaloneModel)

  const availIds = new Set(availableModels.map((m) => m.modelId))
  const baseIds = new Set(baseModels.map((b) => b.value))

  const levelsFor = (base: string): ModelVariant[] =>
    thoughtOrder
      .map((level) => ({ level, acpModelId: `${base}-${level}` }))
      .filter(({ acpModelId }) => availIds.has(acpModelId) && !baseIds.has(acpModelId))
      .map(({ level, acpModelId }) => ({ id: level, acpModelId, thoughtLevel: level }))

  const variantsFor = (base: string): ModelVariant[] => {
    const known = levelsFor(base)
    const knownIds = new Set(known.map((v) => v.acpModelId))
    const prefix = `${base}-`
    const extras: ModelVariant[] = []
    for (const m of availableModels) {
      if (!m.modelId.startsWith(prefix) || knownIds.has(m.modelId) || baseIds.has(m.modelId)) continue
      const suffix = m.modelId.slice(prefix.length)
      if (suffix) extras.push({ id: suffix, acpModelId: m.modelId, thoughtLevel: suffix })
    }
    return [...known, ...extras]
  }

  /** The model agy is asked for when none is chosen: the base itself if agy lists it, else a middling variant. */
  const defaultFor = (base: string, variants: readonly ModelVariant[]): string => {
    if (availIds.has(base)) return base
    return (
      variants.find((v) => v.id === "medium")?.acpModelId ??
      variants.find((v) => v.id === "high")?.acpModelId ??
      variants[0]?.acpModelId ??
      base
    )
  }

  const catalog: AcpDiscoveredModel[] = baseModels.map((base) => {
    const variants = variantsFor(base.value)
    return {
      id: base.value,
      name: cleanDisplayName(base.name, base.value),
      family: base.value,
      variants,
      defaultAcpModelId: defaultFor(base.value, variants),
    }
  })

  const claimed = new Set<string>([...baseIds, ...catalog.flatMap((m) => m.variants.map((v) => v.acpModelId))])
  const leftovers = availableModels.filter((m) => !claimed.has(m.modelId)).map(standaloneModel)

  return [...catalog, ...leftovers]
}

/** The model id agy is asked for, with the base it belongs to and the thinking level it carries. */
type ModelTarget = { acpModelId: string; baseModelId: string; thoughtLevel?: string }

export function resolveAcpModelTarget(
  models: readonly AcpDiscoveredModel[],
  baseModelId: string,
  variant?: string,
): ModelTarget {
  const found = models.find((m) => m.id === baseModelId)
  if (!found) {
    const suffix = variant ? `-${variant}` : ""
    return { baseModelId, acpModelId: `${baseModelId}${suffix}`, thoughtLevel: variant || undefined }
  }
  const asked = variant ? found.variants.find((v) => v.id === variant) : undefined
  const acpModelId = asked?.acpModelId ?? found.defaultAcpModelId
  const landed = asked ?? found.variants.find((v) => v.acpModelId === acpModelId)
  return { baseModelId: found.id, acpModelId, thoughtLevel: landed?.thoughtLevel }
}

export async function discoverAcpModels(
  cwd: string,
  options?: {
    readonly binaryPath?: string
    /**
     * Called with the raw `session/new` result before the catalogue is built, so the plan tier
     * (`_meta.antigravity.tier`) is known from discovery, before the first message is sent.
     */
    readonly onSession?: (session: AcpSessionResult) => void
  },
): Promise<readonly AcpDiscoveredModel[]> {
  const proc = new AcpProcess({ cwd, binaryPath: options?.binaryPath })
  try {
    await proc.initialize()
    const sess = await proc.newSession({ cwd, mcpServers: [] })
    try {
      options?.onSession?.(sess)
    } catch {}
    const catalog = buildModelCatalog(sess)
    if (sess?.sessionId) {
      await proc.closeSession(String(sess.sessionId))
    }
    return catalog
  } finally {
    await proc.dispose()
  }
}
