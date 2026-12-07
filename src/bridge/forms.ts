// Asking the person through OpenCode's own form UI (`ctx.session.form`, OpenCode 2.4.5+).
// Never: answers a form on the person's behalf, or keeps waiting after the turn was aborted.
// Invariants: every form either gets an answer, is dismissed by the person, or is cancelled by us (abort or failure).
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"

/** A form field as OpenCode accepts it (`Form.Field`); kept structural so callers stay free of host types. */
export interface FormField {
  readonly key: string
  readonly type: "string" | "number" | "integer" | "boolean" | "multiselect"
  readonly title?: string
  readonly description?: string
  readonly required?: boolean
  readonly [extra: string]: unknown
}

export type FormAnswer = Readonly<Record<string, string | number | boolean | readonly string[]>>

export type FormState =
  | { readonly status: "pending" }
  | { readonly status: "answered"; readonly answer: FormAnswer }
  | { readonly status: "cancelled" }

export interface FormDeps {
  readonly create: (input: {
    readonly sessionID: string
    readonly title: string
    readonly fields: readonly FormField[]
    readonly metadata?: Readonly<Record<string, unknown>>
  }) => Promise<{ readonly id: string }>
  readonly state: (input: { readonly sessionID: string; readonly formID: string }) => Promise<FormState>
  readonly cancel: (input: { readonly sessionID: string; readonly formID: string }) => Promise<void>
  /**
   * Resolves true when OpenCode reports the form answered or dismissed (`form.replied`, `form.cancelled`), false when
   * `signal` aborts or the event stream ends or fails first. Event-driven: nothing is polled.
   */
  readonly changed: (
    input: { readonly sessionID: string; readonly formID: string },
    signal: AbortSignal,
  ) => Promise<boolean>
}

/**
 * Shows a form and waits for the person. Returns the answer, or undefined when it was dismissed, the signal aborted
 * (the form is then cancelled so it does not linger), or the host could not show it.
 */
export async function askForm(
  deps: FormDeps,
  input: {
    readonly sessionID: string
    readonly title: string
    readonly fields: readonly FormField[]
    readonly metadata?: Readonly<Record<string, unknown>>
  },
  signal?: AbortSignal,
): Promise<FormAnswer | undefined> {
  let formID: string | undefined
  try {
    formID = (await deps.create(input)).id
    const ref = { sessionID: input.sessionID, formID }
    for (;;) {
      if (signal?.aborted) {
        await deps.cancel(ref).catch(() => {})
        return undefined
      }
      // Listen before reading the state, so an answer given in between is not missed. The listener is this round's
      // own: it is stopped as soon as the state is known, so an answered form leaves nothing listening.
      const listening = new AbortController()
      const stop = () => listening.abort()
      signal?.addEventListener("abort", stop, { once: true })
      try {
        const changed = deps.changed(ref, listening.signal)
        const state = await deps.state(ref)
        if (state.status === "answered") return state.answer
        if (state.status === "cancelled") return undefined
        // No event and no abort means OpenCode's event stream is gone: give up on the form rather than spin.
        if (!(await changed) && !signal?.aborted) {
          await deps.cancel(ref).catch(() => {})
          return undefined
        }
      } finally {
        signal?.removeEventListener("abort", stop)
        listening.abort()
      }
    }
  } catch {
    if (formID) await deps.cancel({ sessionID: input.sessionID, formID }).catch(() => {})
    return undefined
  }
}

/**
 * Adapts `ctx.session.form` and OpenCode's form events to FormDeps. Undefined when the host has no form API or no
 * event API (OpenCode before 2.4.5).
 */
export function formDepsFrom(
  session: Plugin.Context["session"],
  run: <A, E>(effect: Effect.Effect<A, E>, options?: { readonly signal?: AbortSignal }) => Promise<A> = (
    effect,
    options,
  ) => Effect.runPromise(effect, options),
  events?: Plugin.Context["event"],
): FormDeps | undefined {
  const form = (session as Partial<Pick<Plugin.Context["session"], "form">>).form
  if (!form || !events) return undefined
  type CreateInput = Parameters<typeof form.create>[0]
  type FormID = Parameters<typeof form.get>[0]["formID"]
  return {
    create: (input) =>
      run(
        form.create({
          sessionID: input.sessionID,
          title: input.title,
          // Structurally the host's Form.Fields; the host validates them on create.
          fields: input.fields as unknown as CreateInput["fields"],
          ...(input.metadata ? { metadata: input.metadata as CreateInput["metadata"] } : {}),
        }),
      ),
    state: async (input) => {
      const detail = await run(form.get({ sessionID: input.sessionID, formID: input.formID as FormID }))
      return detail.state as FormState
    },
    cancel: (input) => run(form.cancel({ sessionID: input.sessionID, formID: input.formID as FormID })),
    changed: (input, signal) =>
      run(
        events.subscribe({ types: ["form.replied", "form.cancelled"] }).pipe(
          Stream.filter((event) => event.data.id === input.formID),
          Stream.runHead,
          Effect.map((event) => event._tag === "Some"),
        ),
        { signal },
      ).catch(() => false),
  }
}
