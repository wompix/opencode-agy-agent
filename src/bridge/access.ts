// Account safety: classifying upstream refusals, the persistent access block, and the host retry policy.
// Never: retries a refused account automatically, lets a block expire on a timer, or clears a block without a
// person's explicit choice.
// Invariants: a tripped block survives plugin reloads (it is persisted) and only `clear` removes it.
import { ACP_PROVIDER_ID } from "../prompt/history.js"
import { askForm, type FormDeps, type FormState } from "./forms.js"

export interface AccessBlock {
  readonly reason: string
  readonly since: number
}

/** Who cleared a block. Only explicit human decisions or account changes qualify; time never does. */
export type AccessClearedBy = "user-retry" | "account-changed"

export interface AccessGateStorage {
  readonly read: () => Promise<unknown>
  readonly write: (block: AccessBlock) => void
  readonly remove: () => Promise<void>
}

/**
 * The access block: tripped by a 403 / PERMISSION_DENIED, persisted, and never expiring on its own. Retrying a denied
 * account on a timer is the automated loop that turns a temporary block into a suspension.
 */
export class AccessGate {
  private block: AccessBlock | undefined
  private loading: Promise<void> | undefined
  /** The stored block could not be read: whether the account is paused is unknown until a read succeeds. */
  private readFailed = false

  constructor(
    private readonly storage: AccessGateStorage,
    private readonly onChange: () => void = () => {},
  ) {}

  /**
   * Restores a persisted block once; concurrent callers share the read. A read that fails is not remembered as "no
   * block": `unknown()` says so, and the next call reads again.
   */
  load(): Promise<void> {
    this.loading ??= (async () => {
      let stored: unknown
      try {
        stored = await this.storage.read()
      } catch {
        this.readFailed = true
        this.loading = undefined
        return
      }
      this.readFailed = false
      if (!stored || typeof stored !== "object") return
      const { reason, since } = stored as { readonly reason?: unknown; readonly since?: unknown }
      this.block = {
        reason: typeof reason === "string" && reason.length > 0 ? reason : "Access denied by upstream",
        since: typeof since === "number" ? since : Date.now(),
      }
    })()
    return this.loading
  }

  current(): AccessBlock | undefined {
    return this.block
  }

  /** Whether the stored block could not be read, so the account may be paused: nothing should reach agy meanwhile. */
  unknown(): boolean {
    return this.block === undefined && this.readFailed
  }

  trip(reason: string): AccessBlock {
    const block: AccessBlock = { reason: reason.trim().slice(0, 180), since: Date.now() }
    this.block = block
    try {
      this.storage.write(block)
    } catch {}
    this.onChange()
    return block
  }

  async clear(_by: AccessClearedBy): Promise<void> {
    this.block = undefined
    try {
      await this.storage.remove()
    } catch {}
    this.onChange()
  }
}

/** The answer key and values of the "try again?" form. */
export const RETRY_FIELD = "decision"
export const RETRY_CHOICE = "retry"
export const KEEP_PAUSED_CHOICE = "keep-paused"

/** OpenCode's form API as the retry question uses it. */
export type RetryFormDeps = FormDeps
export type RetryFormState = FormState

/**
 * Asks the person, in OpenCode's own form UI, whether to try Antigravity again after a refusal. Returns true only for
 * an explicit "Try again". Dismissing the form, aborting the turn, or any failure keeps the block. Asking happens only
 * because a person sent a message, so this is a human decision, never an automated retry.
 */
export async function askToRetryAfterBlock(
  deps: RetryFormDeps,
  sessionID: string,
  block: AccessBlock,
  signal?: AbortSignal,
): Promise<boolean> {
  const answer = await askForm(
    deps,
    {
      sessionID,
      title: "Antigravity refused this account",
      fields: [
        {
          key: RETRY_FIELD,
          type: "string",
          title: "Try Antigravity again?",
          description: `Requests were paused to protect your account: ${block.reason}\nCheck your sign-in with \`agy acp --login\` first.`,
          required: true,
          options: [
            { value: KEEP_PAUSED_CHOICE, label: "Keep paused", description: "Nothing is sent to Antigravity." },
            {
              value: RETRY_CHOICE,
              label: "Try again",
              description: "Send this message once. If Antigravity refuses again, requests pause again.",
            },
          ],
        },
      ],
    },
    signal,
  )
  return answer?.[RETRY_FIELD] === RETRY_CHOICE
}

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

/** The pools that are shared, with the model-id words that put a model in each; checked in this order. */
const QUOTA_POOLS: ReadonlyArray<readonly [QuotaBucket, readonly string[]]> = [
  ["claude-gpt", ["claude", "gpt"]],
  ["gemini", ["gemini", "orchestrator"]],
]

/**
 * Maps a model ID to its upstream quota pool. Claude & GPT models share one
 * pool, Gemini & Orchestrator models share another, everything else is "other".
 */
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  const pool = QUOTA_POOLS.find(([, names]) => names.some((name) => id.includes(name)))
  return pool ? pool[0] : "other"
}

/**
 * Access-level failures, as opposed to quota exhaustion. These mean the account
 * itself is not (or no longer) allowed to talk to the service — the shape a
 * suspension takes. They must never be retried automatically.
 */
export function isAccessDeniedError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED|account.*(disabled|suspended)|violation of terms/i.test(message)
}

/**
 * Applies the Antigravity retry policy to a host `session.hook("retry")` event: OpenCode never retries a failed
 * Antigravity request on its own. A retry resends the prompt with nobody asking for it; for an access-denied error it
 * is the automated loop that turns a block into a suspension, and a quota window is server-side and hours long. agy
 * owns its own transport retries, and a person who wants another attempt sends the message again.
 *
 * In OpenCode 2.4.5 this hook is the only path that re-runs a failed step for this provider (the other two, for
 * OpenAI Responses continuations and empty thinking signatures, never apply). OpenCode builds the event with
 * `decision` pre-filled from its own schedule, runs the hook, then reads `decision` back, so setting it here is what
 * cancels a retry.
 */
export function applyRetryPolicy(input: {
  readonly model?: { readonly providerID?: string }
  decision: { retry: boolean; delay?: number }
}): void {
  if (input.model?.providerID !== ACP_PROVIDER_ID) return
  input.decision = { retry: false }
}

/**
 * Whether an OpenCode `credential.*` event concerns this provider's account. Other providers' account switches must
 * not wipe the Antigravity model list or launch agy to rediscover it.
 */
export function isOwnCredentialEvent(
  event: { readonly data?: { readonly integrationID?: unknown } } | undefined,
): boolean {
  return event?.data?.integrationID === ACP_PROVIDER_ID
}
