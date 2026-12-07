import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { elicitationToForm } from "../../src/prompt/questions.js"
import { AGY_QUESTION_FORM } from "../helpers/agy-form.js"
import { fakeBridgeContext, runTurn, waitUntil } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

describe("agy's ask_question form as an OpenCode form", () => {
  test("the form keeps agy's title", () => {
    expect(elicitationToForm(AGY_QUESTION_FORM)?.title).toBe("The agent has 3 questions.")
  })

  test("questions become fields in natural order, choices merged with typed answers", () => {
    expect(elicitationToForm(AGY_QUESTION_FORM)?.fields).toEqual([
      {
        key: "q1",
        title: "What is your favorite color?",
        type: "string",
        options: [
          { value: "1", label: "(Recommended) Blue" },
          { value: "2", label: "Red" },
        ],
        custom: true,
      },
      {
        key: "q2",
        title: "Which pets?",
        type: "multiselect",
        options: [
          { value: "1", label: "Cat" },
          { value: "2", label: "Dog, small" },
        ],
        custom: true,
      },
      { key: "q10_other", title: "Anything else?", type: "string" },
    ])
  })

  test("answers map back: chosen options to qN, typed text to qN_other", () => {
    const form = elicitationToForm(AGY_QUESTION_FORM)!
    expect(form.toContent({ q1: "2", q2: ["1", "2", "a fish"], q10_other: "no" })).toEqual({
      q1: "2",
      q2: ["1", "2"],
      q2_other: "a fish",
      q10_other: "no",
    })
  })

  test("typed text instead of a choice goes to the typed-answer key", () => {
    expect(elicitationToForm(AGY_QUESTION_FORM)!.toContent({ q1: "Purple" })).toEqual({ q1_other: "Purple" })
  })

  test.each([
    { name: "no answer", answer: {} as Record<string, string> },
    { name: "an empty answer", answer: { q1: "" } as Record<string, string> },
  ])("$name is never accepted as an empty payload", ({ answer }) => {
    expect(elicitationToForm(AGY_QUESTION_FORM)!.toContent(answer)).toBeUndefined()
  })
})

describe("generic elicitation schemas as OpenCode forms", () => {
  const genericForm = () =>
    elicitationToForm({
      requestedSchema: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", title: "string", description: "Your name" },
          ok: { type: "boolean", title: "Proceed?", default: true },
          count: { type: "integer", title: "How many", minimum: 1, maximum: 5 },
          size: { type: "string", title: "Size", enum: ["s", "m"], enumNames: ["Small", "Medium"] },
        },
      },
    })!

  test("the form is titled after Antigravity asking", () => {
    expect(genericForm().title).toBe("Antigravity is asking")
  })

  test("boolean, numbers, enums and required map like OpenCode's MCP elicitations", () => {
    expect(genericForm().fields).toEqual([
      { key: "count", title: "How many", type: "integer", minimum: 1, maximum: 5 },
      { key: "name", title: "Your name", required: true, type: "string" },
      { key: "ok", title: "Proceed?", type: "boolean", default: true },
      {
        key: "size",
        title: "Size",
        type: "string",
        options: [
          { value: "s", label: "Small" },
          { value: "m", label: "Medium" },
        ],
        custom: false,
      },
    ])
  })

  test("generic answers pass through unchanged", () => {
    expect(genericForm().toContent({ ok: false, count: 2, name: "Ada" })).toEqual({ ok: false, count: 2, name: "Ada" })
  })

  test.each([
    { name: "a url elicitation", elicitation: { mode: "url", url: "https://example.com" } },
    {
      name: "a field that is not a scalar or list",
      elicitation: { requestedSchema: { type: "object", properties: { x: { type: "object" } } } },
    },
    { name: "a form with no fields", elicitation: { requestedSchema: { type: "object", properties: {} } } },
  ])("a form that cannot be shown faithfully is declined: $name", ({ elicitation }) => {
    expect(elicitationToForm(elicitation as any)).toBeUndefined()
  })
})

describe("a turn in which agy's question is shown as an OpenCode form", () => {
  const SESSION = "ses-q"
  const ANSWERED = { q1: "1", q2: ["1"], q10_other: "no" }

  /** A bridge whose agy asks AGY_QUESTION_FORM during its prompt; the form API answers as `answer` says. */
  function formBridge(opts: { answer?: "pick" | "dismiss" | "never"; formApi?: boolean } = {}) {
    const { answer = "pick", formApi = true } = opts
    const created: any[] = []
    const cancelled: string[] = []
    const state = {
      pick: { status: "answered", answer: ANSWERED },
      dismiss: { status: "cancelled" },
      never: { status: "pending" },
    }
    const form = formApi
      ? {
          create: (input: any) =>
            Effect.sync(() => {
              created.push(input)
              return { id: `frm_${created.length}` }
            }),
          get: () => Effect.succeed({ state: state[answer] }),
          cancel: (input: any) => Effect.sync(() => void cancelled.push(input.formID)),
        }
      : undefined
    const responses: any[] = []
    const bridge = new SessionBridgeManager(fakeBridgeContext({ form }), "/tmp/acp-test-dir", {
      createProc: (procOptions) =>
        fakeAcpProcess(
          {
            sessionId: "acp-question",
            prompt: async ({ sid, proc }) => {
              proc.emitUpdate(
                { sessionUpdate: "tool_call", toolCallId: "ask", kind: "other", status: "in_progress" },
                sid,
              )
              responses.push(await proc.elicit(AGY_QUESTION_FORM))
              proc.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" }, sid)
              proc.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Thanks" } }, sid)
              return { stopReason: "end_turn" }
            },
          },
          procOptions,
        ),
    })
    const run = () => runTurn(bridge, "gemini-4-neon", SESSION, "Ask me")
    return { bridge, run, created, cancelled, responses }
  }

  test("the question is shown as one OpenCode form for the session", async () => {
    const t = formBridge()
    await t.run()
    expect(t.created).toHaveLength(1)
    expect(t.created[0]).toMatchObject({ sessionID: SESSION, title: "The agent has 3 questions." })
    await t.bridge.disposeAll()
  })

  test("the person's answer goes back to agy", async () => {
    const t = formBridge()
    await t.run()
    expect(t.responses).toEqual([{ action: "accept", content: ANSWERED }])
    await t.bridge.disposeAll()
  })

  test("no fake `question` tool call is made: agy's own ask_question call simply completes", async () => {
    const t = formBridge()
    const parts = await t.run()
    expect(parts.some((p) => p.type === "tool-call" && p.toolName === "question")).toBe(false)
    expect(parts.find((p) => p.type === "text-delta")?.delta).toBe("Thanks")
    await t.bridge.disposeAll()
  })

  test("dismissing the form cancels the question", async () => {
    const t = formBridge({ answer: "dismiss" })
    await t.run()
    expect(t.responses).toEqual([{ action: "cancel" }])
    await t.bridge.disposeAll()
  })

  test("without OpenCode's form API the question is cancelled, never answered", async () => {
    const t = formBridge({ formApi: false })
    await t.run()
    expect(t.responses).toEqual([{ action: "cancel" }])
    await t.bridge.disposeAll()
  })

  test("Esc on the turn withdraws an open question", async () => {
    const t = formBridge({ answer: "never" })
    const running = t.run()
    await waitUntil(() => t.created.length === 1)
    await t.bridge.disposeSession(SESSION, "interrupted")
    await waitUntil(() => t.responses.length === 1)
    expect(t.cancelled).toEqual(["frm_1"])
    expect(t.responses).toEqual([{ action: "cancel" }])
    await running.catch(() => {})
    await t.bridge.disposeAll()
  })
})
