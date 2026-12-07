import { describe, expect, test } from "bun:test"
import { advancePrompt, nextPromptState, promptIsOver } from "../../src/bridge/stream.js"

const result = { stopReason: "end_turn" }
const error = new Error("boom")
const states = {
  waiting: { phase: "waiting" },
  running: { phase: "running" },
  settled: { phase: "settled", result },
  failed: { phase: "failed", error },
  stopped: { phase: "stopped" },
} as const
const events = {
  dispatch: { type: "dispatch" },
  result: { type: "result", result },
  error: { type: "error", error },
  refused: { type: "refused" },
  steer: { type: "steer" },
} as const

type State = keyof typeof states
type Event = keyof typeof events

describe("the prompt state machine", () => {
  // Every (state, event) pair: the expected next phase, or undefined when the event is ignored.
  const table: Record<State, Record<Event, string | undefined>> = {
    waiting: { dispatch: "running", result: undefined, error: undefined, refused: undefined, steer: undefined },
    running: { dispatch: undefined, result: "settled", error: "failed", refused: "stopped", steer: "running" },
    // A steer that arrives just after agy finished starts the next prompt of the same turn.
    settled: { dispatch: undefined, result: undefined, error: undefined, refused: undefined, steer: "running" },
    // A failed or refused turn is never steered back into motion.
    failed: { dispatch: undefined, result: undefined, error: undefined, refused: undefined, steer: undefined },
    stopped: { dispatch: undefined, result: undefined, error: undefined, refused: undefined, steer: undefined },
  }

  test.each(
    (Object.keys(table) as State[]).flatMap((state) =>
      (Object.keys(table[state]) as Event[]).map((event) => ({ state, event, expected: table[state][event] })),
    ),
  )("$state + $event -> $expected", ({ state, event, expected }) => {
    expect(nextPromptState(states[state], events[event])?.phase).toBe(expected as any)
  })

  test("a settled prompt keeps its result, a failed one its error", () => {
    expect(nextPromptState(states.running, events.result)).toEqual({ phase: "settled", result })
    expect(nextPromptState(states.running, events.error)).toEqual({ phase: "failed", error })
  })

  test("advancePrompt only changes the turn for an allowed event", () => {
    const turn: any = { state: { phase: "running" } }
    expect(advancePrompt(turn, events.refused)).toBe(true)
    expect(turn.state.phase).toBe("stopped")
    // A late result after an upstream stop is ignored, not turned into a success.
    expect(advancePrompt(turn, events.result)).toBe(false)
    expect(turn.state.phase).toBe("stopped")
    expect(promptIsOver(turn)).toBe(true)
  })
})
