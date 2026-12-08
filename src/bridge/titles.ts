// Purpose: keeps the conversation title agy generates on its own (ACP `session_info_update`) so OpenCode's title hook can
// use it instead of asking a model for one.
// Never: renames a conversation itself (OpenCode owns titles: the hook hands the title to OpenCode, which applies it
// only while the conversation is still untitled), or asks agy for a title.
// Invariants: every wait settles exactly once (a title, the timeout, an abort, or forgetting the conversation); a wait
// that timed out is not repeated for the same conversation.

/** How long OpenCode's title request waits for agy's title. agy sent it ~1.5 s after the first prompt (F31). */
export const AGY_TITLE_WAIT_MS = 20_000
/** OpenCode keeps titles to 100 characters; a longer one from agy is cut the same way OpenCode would. */
const MAX_TITLE_LENGTH = 100

interface Waiter {
  readonly settle: (title: string | undefined) => void
}

interface Entry {
  title?: string
  /** A wait already ran out for this conversation: later title requests do not wait again. */
  timedOut?: boolean
  readonly waiters: Set<Waiter>
}

/** agy's latest generated title for each OpenCode conversation, and the title requests waiting for one. */
export class AgyTitles {
  private readonly entries = new Map<string, Entry>()

  private entry(sessionID: string): Entry {
    let entry = this.entries.get(sessionID)
    if (!entry) {
      entry = { waiters: new Set() }
      this.entries.set(sessionID, entry)
    }
    return entry
  }

  /** Records a title agy sent (untrusted input: only a non-empty string counts) and answers anyone waiting for it. */
  note(sessionID: string, title: unknown): void {
    const clean = cleanTitle(title)
    if (!clean) return
    const entry = this.entry(sessionID)
    entry.title = clean
    for (const waiter of [...entry.waiters]) waiter.settle(clean)
  }

  /**
   * agy's title for the conversation: at once when it has arrived, else when it arrives, else `undefined` after
   * `timeoutMs` (or at once when an earlier wait for this conversation already ran out), on abort, or when the
   * conversation is forgotten.
   */
  wait(sessionID: string, timeoutMs = AGY_TITLE_WAIT_MS, signal?: AbortSignal): Promise<string | undefined> {
    const entry = this.entry(sessionID)
    if (entry.title) return Promise.resolve(entry.title)
    if (entry.timedOut || signal?.aborted) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        entry.timedOut = true
        waiter.settle(undefined)
      }, timeoutMs)
      const aborted = () => waiter.settle(undefined)
      const waiter: Waiter = {
        settle: (title) => {
          if (!entry.waiters.delete(waiter)) return
          clearTimeout(timer)
          signal?.removeEventListener("abort", aborted)
          resolve(title)
        },
      }
      entry.waiters.add(waiter)
      signal?.addEventListener("abort", aborted, { once: true })
    })
  }

  /** Drops what is kept for a conversation (deleted); anyone still waiting gets `undefined`. */
  forget(sessionID: string): void {
    const entry = this.entries.get(sessionID)
    if (!entry) return
    this.entries.delete(sessionID)
    for (const waiter of [...entry.waiters]) waiter.settle(undefined)
  }

  /** Drops everything (plugin disposal). */
  clear(): void {
    for (const sessionID of [...this.entries.keys()]) this.forget(sessionID)
  }
}

/** A title on one line, cut by character (never through an emoji) to OpenCode's length; undefined when empty. */
function cleanTitle(title: unknown): string | undefined {
  if (typeof title !== "string") return undefined
  const line = title.replace(/\s+/g, " ").trim()
  if (!line) return undefined
  const characters = Array.from(line)
  return characters.length > MAX_TITLE_LENGTH ? `${characters.slice(0, MAX_TITLE_LENGTH - 3).join("")}...` : line
}
