/**
 * What to do when OpenCode ships its own provider under the same id.
 *
 * This plugin registers `antigravity`, the id OpenCode's own Antigravity work
 * uses. If OpenCode provides one itself, the official provider should win:
 * the server part steps aside instead of silently replacing it, and the TUI
 * shows one native toast saying so.
 */

/** The `package` this plugin gives its own provider; anything else under the same id is not ours. */
export const PROVIDER_PACKAGE = "aisdk:opencode-agy-agent"

const CONFLICT_TITLE = "Antigravity"
export const CONFLICT_MESSAGE =
  "OpenCode provides its own Antigravity provider, so opencode-agy-agent's is not in use. You can remove this plugin."

/** Server side: true when a provider with our id already exists and is not ours. */
export function shouldDeferToExisting(
  existing: { readonly provider?: { readonly package?: unknown } } | undefined,
): boolean {
  return existing !== undefined && existing.provider?.package !== PROVIDER_PACKAGE
}

/** TUI side: true when the provider under our id is not ours. A missing provider is not a conflict. */
export function hasForeignProvider(
  providers: ReadonlyArray<{ readonly id?: unknown; readonly package?: unknown }> | undefined,
  id: string,
): boolean {
  return (providers ?? []).some((p) => p?.id === id && p.package !== PROVIDER_PACKAGE)
}

export type ConflictOutcome = "notified" | "no-conflict" | "already-notified"

export interface ConflictCheckDeps {
  readonly providerID: string
  readonly list: () => Promise<ReadonlyArray<{ readonly id?: unknown; readonly package?: unknown }> | undefined>
  readonly alreadyNotified: () => boolean
  readonly markNotified: () => Promise<void>
  readonly toast: (toast: {
    readonly title: string
    readonly message: string
    readonly variant: "warning"
    readonly duration: number
  }) => void
}

/** Shows the notice at most once. Never throws: a failed check must not affect the TUI. */
export async function runConflictCheck(deps: ConflictCheckDeps): Promise<ConflictOutcome> {
  try {
    if (deps.alreadyNotified()) return "already-notified"
    if (!hasForeignProvider(await deps.list(), deps.providerID)) return "no-conflict"
    deps.toast({ title: CONFLICT_TITLE, message: CONFLICT_MESSAGE, variant: "warning", duration: 20_000 })
    await deps.markNotified()
    return "notified"
  } catch {
    return "no-conflict"
  }
}
