// The model catalogue and plan tier: what the signed-in agy account offers, cached in plugin storage and shared by
// every plugin load in the process (one per project location, and again on each reload).
// Never: starts agy itself (discovery is injected), or discovers for an account Google has refused.
// Invariants: at most one discovery in flight per process; a service restart asks agy at most once; an unknown model
// id is refreshed for once, never in a loop.
import { applyConfigOptions, buildModelCatalog, FALLBACK_MODELS } from "../acp/catalog.js"
import type { AcpConfigOption, AcpDiscoveredModel, AcpSessionResult } from "../acp/protocol.js"

export interface AccountTier {
  readonly name: string
  readonly id?: string
}

const MODEL_CATALOG_STORAGE_KEY = "opencode-agy-agent:model-catalog:v1"

const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/** Minimum gap between TTL-driven refresh attempts. */
const TTL_RETRY_MS = 10 * 60 * 1000

/** A catalogue a live session confirmed is written back to storage at most this often (its timestamp only changes). */
const CONFIRMED_PERSIST_MS = 60 * 60 * 1000

let sharedCatalog: readonly AcpDiscoveredModel[] | undefined

let sharedCatalogUpdatedAt = 0

let sharedDiscoveryPromise: Promise<readonly AcpDiscoveredModel[]> | undefined

/** Bumped by an account switch, so a discovery started for the previous account writes nothing. */
let catalogGeneration = 0

/**
 * The plan tier, shared like the catalogue. Without it, every later plugin load saw "tier unknown" and forced its own
 * discovery, so a service restart launched agy about once per load.
 */
let sharedTier: AccountTier | undefined

/** A discovery already ran in this process, so an account that reports no tier is not asked again on every load. */
let tierLookedUp = false

export function resetCatalogStateForTests(): void {
  sharedCatalog = undefined
  sharedCatalogUpdatedAt = 0
  sharedDiscoveryPromise = undefined
  sharedTier = undefined
  tierLookedUp = false
}

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).id === "string" &&
      typeof (item as Record<string, unknown>).name === "string" &&
      typeof (item as Record<string, unknown>).defaultAcpModelId === "string" &&
      Array.isArray((item as Record<string, unknown>).variants),
  )
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({ ...m, family: m.family || m.id }))
}

function sameCatalog(a: readonly AcpDiscoveredModel[], b: readonly AcpDiscoveredModel[]): boolean {
  return catalogSignature(a) === catalogSignature(b)
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]))
}

function tierFrom(value: unknown): AccountTier | undefined {
  if (!value || typeof value !== "object") return undefined
  const { name, id } = value as { readonly name?: unknown; readonly id?: unknown }
  if (typeof name !== "string" || name.length === 0) return undefined
  return { name, ...(typeof id === "string" && id.length > 0 ? { id } : {}) }
}

export interface CatalogStoreDeps {
  readonly defaultCwd: string
  /** Plugin storage, already bound to the plugin's Effect context. Failures are swallowed by the store. */
  readonly storage: {
    readonly get: (key: string) => Promise<unknown>
    readonly set: (key: string, value: unknown) => Promise<unknown>
    readonly remove: (key: string) => Promise<unknown>
  }
  /** One discovery: starts agy, opens a session, returns its models. */
  readonly discover: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
  /** Whether Google has refused the account (loads the persisted block first). */
  readonly isBlocked: () => Promise<boolean>
  /** The plan tier changed (the status file shows it). */
  readonly onTierChanged: () => void
  /** The model list changed (the provider reloads). */
  readonly onModelsChanged: () => void
}

export class ModelCatalogStore {
  private catalog: readonly AcpDiscoveredModel[] =
    sharedCatalog && sharedCatalog.length > 0 ? sharedCatalog : FALLBACK_MODELS
  private tier?: AccountTier
  private lastTtlRefreshAt = 0
  /** Unknown model ids already refreshed for once: no refresh loops. */
  private readonly refreshedForUnknownModel = new Set<string>()

  constructor(private readonly deps: CatalogStoreDeps) {}

  models(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  accountTier(): AccountTier | undefined {
    return this.tier
  }

  /** The tier is unknown and no discovery has asked agy for it yet in this process (worth one startup discovery). */
  needsTierLookup(): boolean {
    return this.tier === undefined && !tierLookedUp
  }

  async loadCached(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    if (sharedCatalog && sharedCatalog.length > 0) {
      const prevSig = catalogSignature(this.catalog)
      this.catalog = sharedCatalog
      this.tier ??= sharedTier
      return {
        stale: Date.now() - sharedCatalogUpdatedAt > MODEL_CATALOG_TTL_MS,
        changed: prevSig !== catalogSignature(sharedCatalog),
      }
    }

    try {
      const raw = (await this.deps.storage.get(MODEL_CATALOG_STORAGE_KEY)) as
        | { readonly updatedAt?: unknown; readonly models?: unknown; readonly tier?: unknown }
        | undefined
      if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
        const normalized = normalizeCatalog(raw.models)
        const cachedTier = tierFrom(raw.tier)
        if (cachedTier) {
          this.tier = cachedTier
          sharedTier ??= cachedTier
        }
        const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0
        const changed = !sameCatalog(this.catalog, normalized)
        sharedCatalog = normalized
        sharedCatalogUpdatedAt = updatedAt
        this.catalog = normalized
        return { stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS, changed }
      }
    } catch {}

    return { stale: true, changed: false }
  }

  /** Reads `_meta.antigravity.tier` from a session/new or session/resume result. */
  captureTier(result: AcpSessionResult | undefined): void {
    const next = tierFrom(result?._meta?.antigravity?.tier)
    if (!next) return
    const changed = this.tier?.name !== next.name || this.tier?.id !== next.id
    this.tier = next
    sharedTier = next
    if (changed) this.deps.onTierChanged()
  }

  async refresh(options?: {
    readonly force?: boolean
    /** Treat the catalogue as fresh when younger than this (default: the 6 h TTL). */
    readonly maxAgeMs?: number
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    // Discovery starts agy and opens a session. Never do that for an account Google has refused: that would be
    // automated traffic to a blocked account, the exact pattern the block exists to stop.
    if (await this.deps.isBlocked()) return { models: this.catalog, changed: false }
    if (
      !options?.force &&
      sharedCatalog &&
      sharedCatalog.length > 0 &&
      Date.now() - sharedCatalogUpdatedAt <= (options?.maxAgeMs ?? MODEL_CATALOG_TTL_MS)
    ) {
      const changed = catalogSignature(this.catalog) !== catalogSignature(sharedCatalog)
      this.catalog = sharedCatalog
      return { models: this.catalog, changed }
    }

    if (!sharedDiscoveryPromise) {
      const generation = catalogGeneration
      sharedDiscoveryPromise = (async () => {
        const discovered = await this.deps.discover(this.deps.defaultCwd)
        // An account switch while this ran: its models belong to the previous account.
        if (generation !== catalogGeneration) return []
        tierLookedUp = true
        // agy reported no model list (its result fell back to the built-in one): nothing was learned, so the real
        // catalogue is kept and not stamped fresh.
        const normalized = discovered === FALLBACK_MODELS ? [] : normalizeCatalog(discovered)
        if (normalized.length > 0) {
          const updatedAt = Date.now()
          sharedCatalog = normalized
          sharedCatalogUpdatedAt = updatedAt
          await this.persist(normalized, updatedAt)
        }
        return normalized
      })().finally(() => {
        sharedDiscoveryPromise = undefined
      })
    }

    const normalized = await sharedDiscoveryPromise
    if (normalized.length === 0) return { models: this.catalog, changed: false }

    const prevSig = catalogSignature(this.catalog)
    this.catalog = normalized
    return { models: normalized, changed: prevSig !== catalogSignature(normalized) }
  }

  /** `refresh`, never throwing; tells the provider when the list changed. */
  async refreshInBackground(options?: { readonly force?: boolean; readonly maxAgeMs?: number }): Promise<boolean> {
    try {
      const { changed } = await this.refresh({ force: options?.force ?? false, maxAgeMs: options?.maxAgeMs })
      if (changed) this.deps.onModelsChanged()
      return changed
    } catch {
      return false
    }
  }

  /**
   * Drops per-account knowledge after a credential switch: the tier and the stored model catalogue belong to the
   * identity that reported them, so a new account must not inherit the previous one's.
   */
  async resetAccount(): Promise<void> {
    this.tier = undefined
    sharedTier = undefined
    tierLookedUp = false
    sharedCatalog = undefined
    sharedCatalogUpdatedAt = 0
    sharedDiscoveryPromise = undefined
    catalogGeneration++
    // The built-in list until the new account's own is discovered: never an empty picker, even while a refresh
    // cannot run (a paused account, agy missing).
    this.catalog = FALLBACK_MODELS
    try {
      await this.deps.storage.remove(MODEL_CATALOG_STORAGE_KEY)
    } catch {}
    this.deps.onTierChanged()
    this.deps.onModelsChanged()
  }

  /**
   * Whether a loaded catalogue has aged past its TTL and is due a background refresh. At most one attempt per
   * TTL_RETRY_MS, so a discovery that keeps failing does not launch agy on every turn.
   */
  refreshDue(now = Date.now()): boolean {
    if (sharedCatalogUpdatedAt === 0 || now - sharedCatalogUpdatedAt <= MODEL_CATALOG_TTL_MS) return false
    if (now - this.lastTtlRefreshAt < TTL_RETRY_MS) return false
    this.lastTtlRefreshAt = now
    return true
  }

  /**
   * A session/new or session/resume result carries the live model list; adopt it when it differs. When it carries the
   * full list and that matches, the catalogue was just confirmed: it counts as fresh, so the TTL does not launch a
   * separate discovery process to learn the same thing (D10). The stored copy's timestamp is rewritten at most hourly.
   */
  adoptLive(res: AcpSessionResult): void {
    if (!res?.models?.availableModels?.length && !res?.configOptions?.length) return
    const live = normalizeCatalog(buildModelCatalog(res))
    if (live.length === 0) return
    if (catalogSignature(live) !== catalogSignature(this.catalog)) {
      this.replace(live)
      return
    }
    if (!res.models?.availableModels?.length || sharedCatalog !== this.catalog) return
    const now = Date.now()
    const persistDue = now - sharedCatalogUpdatedAt > CONFIRMED_PERSIST_MS
    sharedCatalogUpdatedAt = now
    if (persistDue) void this.persist(this.catalog, now)
  }

  /**
   * Keeps the variants in step with what agy currently accepts. Deliberately narrow: a `config_option_update`
   * carries only base ids with no availableModels, so a rebuild would erase every thinking-level variant. It only
   * reacts to an option set that no longer offers `thought_level` (orchestrator models).
   */
  applyConfigOptions(options: readonly AcpConfigOption[]): void {
    const next = applyConfigOptions(this.catalog, options)
    if (next) this.replace(next)
  }

  /** Undefined when agy offers `modelID`; otherwise the message to show, after one refresh per unknown id. */
  async checkOffered(modelID: string): Promise<string | undefined> {
    if (this.catalog.some((m) => m.id === modelID)) return undefined
    if (!this.refreshedForUnknownModel.has(modelID)) {
      // Counted only once a refresh really ran: a failed discovery (agy missing for a moment) is not the answer.
      try {
        const { changed } = await this.refresh({ force: true })
        this.refreshedForUnknownModel.add(modelID)
        if (changed) this.deps.onModelsChanged()
      } catch {}
      if (this.catalog.some((m) => m.id === modelID)) return undefined
    }
    if (this.catalog.length === 0) return undefined
    return `Antigravity does not offer the model "${modelID}" for this account. Pick another Antigravity model.`
  }

  private replace(models: readonly AcpDiscoveredModel[]): void {
    const updatedAt = Date.now()
    this.catalog = models
    sharedCatalog = models
    sharedCatalogUpdatedAt = updatedAt
    void this.persist(models, updatedAt)
    this.deps.onModelsChanged()
  }

  private async persist(models: readonly AcpDiscoveredModel[], updatedAt: number): Promise<void> {
    try {
      await this.deps.storage.set(MODEL_CATALOG_STORAGE_KEY, {
        version: 2,
        updatedAt,
        models,
        tier: this.tier ?? null,
      })
    } catch {}
  }
}
