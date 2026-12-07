import { afterEach, describe, expect, test } from "bun:test"
import type { AcpSessionUpdate } from "../../src/acp/protocol.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { elicitationToQuestions, parseQuestionToolAnswers } from "../../src/prompt/question-tool.js"
import { AGY_QUESTION_FORM, agyQuestionForm, singleChoiceQuestion } from "../helpers/agy-form.js"
import { fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { agyTurn, toolResult, userText } from "../helpers/conversation.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

describe("WORKAROUND (D13): agy's ask_question form as OpenCode questions", () => {
  describe("each agy question becomes one OpenCode question", () => {
    const asked = () => elicitationToQuestions(AGY_QUESTION_FORM)!.questions

    test("in agy's order, headed by its number", () => {
      expect(asked().map((q) => [q.header, q.question])).toEqual([
        ["Question 1", "What is your favorite color?"],
        ["Question 2", "Which pets?"],
        ["Question 3", "Anything else?"],
      ])
    })

    test("agy's choices become options, and free text has none", () => {
      expect(asked().map((q) => q.options.map((o) => o.label))).toEqual([
        ["(Recommended) Blue", "Red"],
        ["Cat", "Dog, small"],
        [],
      ])
    })

    test("only the multi-select is marked multiple", () => {
      expect(asked().map((q) => q.multiple === true)).toEqual([false, true, false])
    })
  })

  test("chosen options answer as their numbers, typed text as the `_other` key", () => {
    const bridged = elicitationToQuestions(AGY_QUESTION_FORM)!
    expect(bridged.respond([["Red"], ["Cat", "Dog, small", "a fish"], ["no"]])).toEqual({
      q1: "2",
      q2: ["1", "2"],
      q2_other: "a fish",
      q10_other: "no",
    })
  })

  test("typed text replaces a single choice, as in OpenCode", () => {
    const bridged = elicitationToQuestions(AGY_QUESTION_FORM)!
    expect(bridged.respond([["Purple"], [], []])).toEqual({ q1_other: "Purple" })
  })

  test("an empty answer set is refused rather than accepted", () => {
    const bridged = elicitationToQuestions(AGY_QUESTION_FORM)!
    expect(bridged.respond([[], [], []])).toBeUndefined()
  })

  test.each([
    { name: "a url elicitation", form: { mode: "url", url: "https://example.com" } },
    {
      name: "a field that is not a scalar or list",
      form: { requestedSchema: { type: "object", properties: { x: { type: "object" } } } },
    },
  ])("declines $name", ({ form }) => {
    expect(elicitationToQuestions(form)).toBeUndefined()
  })
})

describe("WORKAROUND (D13): reading answers back from the question tool's output", () => {
  const summary = (answers: string) =>
    `User has answered your questions: ${answers}. You can now continue with the user's answers in mind.`

  test.each([
    { name: "Unanswered reads as no answer", question: 0, expected: [] },
    {
      name: "a label that contains a comma stays whole beside typed text",
      question: 1,
      expected: ["Dog, small", "a fish, really"],
    },
    { name: "typed text with escaped quotes is kept verbatim", question: 2, expected: ['yes, \\"quoted\\"'] },
  ] as Array<{ name: string; question: number; expected: string[] }>)("$name", ({ question, expected }) => {
    const questions = elicitationToQuestions(AGY_QUESTION_FORM)!.questions
    const text = summary(
      '"What is your favorite color?"="Unanswered", ' +
        '"Which pets?"="Dog, small, a fish, really", "Anything else?"="yes, \\"quoted\\""',
    )
    expect(parseQuestionToolAnswers(text, questions)?.[question]).toEqual(expected)
  })

  test("a question title that contains quotes is still matched", () => {
    const form = agyQuestionForm({
      message: "The agent has 2 questions.",
      questions: [
        singleChoiceQuestion('What does "foo" mean?', [{ value: "1", label: "A" }]),
        singleChoiceQuestion("Second?", [{ value: "1", label: "B" }]),
      ],
    })
    const questions = elicitationToQuestions(form)!.questions
    const text = summary('"What does "foo" mean?"="A", "Second?"="B"')
    expect(parseQuestionToolAnswers(text, questions)).toEqual([["A"], ["B"]])
  })

  test("output in any other wording is not parsed", () => {
    const questions = elicitationToQuestions(AGY_QUESTION_FORM)!.questions
    expect(parseQuestionToolAnswers("something else", questions)).toBeUndefined()
  })

  describe("OpenCode 2.4.5's answer wording", () => {
    // Copied from OpenCode 2.4.5 core/src/tool/plugin/question.ts (`toModelContent`). If OpenCode changes it, the
    // parser must follow; this test is the reminder.
    const toModelContent = (questions: readonly { question: string }[], answers: readonly string[][]) =>
      summary(
        questions
          .map((q, i) => `"${q.question}"="${answers[i]?.length ? answers[i].join(", ") : "Unanswered"}"`)
          .join(", "),
      )

    test("answers written exactly as OpenCode writes them are read back", () => {
      const questions = [
        {
          question: "Pick one",
          header: "Q1",
          options: [
            { label: "A", description: "" },
            { label: "B", description: "" },
          ],
        },
        {
          question: "Pick many",
          header: "Q2",
          options: [
            { label: "x", description: "" },
            { label: "y", description: "" },
          ],
          multiple: true,
        },
        { question: "Say something", header: "Q3", options: [] },
      ]
      const text = toModelContent(questions, [["B"], ["x", "typed"], []])
      expect(parseQuestionToolAnswers(text, questions)).toEqual([["B"], ["x", "typed"], []])
    })
  })
})

describe("WORKAROUND (D13): a turn in which agy asks through OpenCode's question tool", () => {
  const SESSION = "ses-question"
  const MODEL = "gemini-4-neon"
  const USER = userText("Ask me")
  const ASK_CALL: AcpSessionUpdate = {
    sessionUpdate: "tool_call",
    toolCallId: "ask",
    kind: "other",
    status: "in_progress",
    rawInput: { questions: [{ question: "What is your favorite color?" }] },
  }
  const RUN_CALL: AcpSessionUpdate = {
    sessionUpdate: "tool_call",
    toolCallId: "run",
    name: "run_command",
    status: "in_progress",
  }
  const ANSWERED_BLUE_CAT =
    'User has answered your questions: "What is your favorite color?"="(Recommended) Blue", ' +
    '"Which pets?"="Cat", "Anything else?"="Unanswered". You can now continue with the user\'s answers in mind.'
  const BLUE_CAT_ELICITATION = { action: "accept", content: { q1: "1", q2: ["1"] } }

  /** A bridge whose prompt has agy ask AGY_QUESTION_FORM after `opens` ran; `responses` collects what agy gets back. */
  function questionBridge(
    options: {
      questionTool?: boolean
      opens?: (onUpdate: (sid: string, update: AcpSessionUpdate) => void, sid: string) => void
      ctx?: any
    } = {},
  ) {
    const { questionTool = true, ctx = fakeBridgeContext() } = options
    const opens = options.opens ?? ((onUpdate, sid) => onUpdate(sid, ASK_CALL))
    const responses: any[] = []
    let releasePrompt!: () => void
    const promptDone = new Promise<void>((resolve) => (releasePrompt = resolve))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: (procOptions) =>
        fakeAcpProcess(
          {
            sessionId: "acp-question",
            prompt: async ({ sid }) => {
              opens(procOptions.onUpdate!, sid)
              responses.push(await procOptions.onElicitation!(AGY_QUESTION_FORM))
              procOptions.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" })
              procOptions.onUpdate?.(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Thanks" },
              })
              releasePrompt()
              return { stopReason: "end_turn" }
            },
          },
          procOptions,
        ),
    })
    bridge.updateContextSnapshot(SESSION, {
      systemText: "",
      agent: "build",
      tools: questionTool ? { question: { description: "Ask", input: {} } } : {},
    })
    const ask = () => runTurn(bridge, MODEL, SESSION, [USER])
    const questionCallOf = (parts: any[]) => parts.find((p) => p.type === "tool-call" && p.toolName === "question")
    /** The turn after the person answered the dispatched question call. */
    const answer = (callId: string, output: string) =>
      runTurn(bridge, MODEL, SESSION, [
        USER,
        agyTurn({
          metadata: null,
          tools: [{ type: "tool-call", toolCallId: callId, toolName: "question", input: {} }],
        }),
        toolResult(callId, output, "question"),
      ])
    return { bridge, responses, promptDone, ask, answer, questionCallOf }
  }

  test("the open ask_question call is closed and the question is dispatched to OpenCode", async () => {
    const { bridge, ask, questionCallOf } = questionBridge()
    const parts = await ask()
    expect(parts.find((p) => p.type === "tool-result")).toMatchObject({ toolCallId: "ask", isError: false })
    expect(JSON.parse(questionCallOf(parts).input).questions).toHaveLength(3)
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    await bridge.disposeAll()
  })

  test("the person's answers go back to agy and the turn continues", async () => {
    const { bridge, responses, ask, answer, questionCallOf } = questionBridge()
    const call = questionCallOf(await ask())
    const second = await answer(call.toolCallId, ANSWERED_BLUE_CAT)
    expect(responses).toEqual([BLUE_CAT_ELICITATION])
    // Updates for agy's settled ask_question call are ignored.
    expect(second.filter((p) => p.type === "tool-result")).toHaveLength(0)
    expect(second.find((p) => p.type === "text-delta")?.delta).toBe("Thanks")
    await bridge.disposeAll()
  })

  test("the answers OpenCode stored with the call are read, not its model-facing sentence", async () => {
    let questionCallId = ""
    const answers = [["(Recommended) Blue"], ["Cat"], []]
    // The stored conversation, as `ctx.session.context` returns it once the person has answered.
    const stored = () => ({
      type: "assistant",
      content: [
        { type: "tool", id: questionCallId, name: "question", state: { status: "completed", metadata: { answers } } },
      ],
    })
    const ctx = fakeBridgeContext({ sessionContext: () => [stored()] })
    const { bridge, responses, ask, answer, questionCallOf } = questionBridge({ ctx })
    questionCallId = questionCallOf(await ask()).toolCallId
    // A future OpenCode may word its model-facing summary differently: the stored answers do not depend on it.
    await answer(questionCallId, "The person picked some options.")
    expect(responses).toEqual([BLUE_CAT_ELICITATION])
    await bridge.disposeAll()
  })

  test("dismissing the question cancels the elicitation", async () => {
    const { bridge, responses, ask, questionCallOf } = questionBridge()
    const call = questionCallOf(await ask())
    await runTurn(bridge, MODEL, SESSION, [USER, toolResult(call.toolCallId, "dismissed", "question", "error-text")])
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("without the question tool nothing is asked and the elicitation is cancelled", async () => {
    const { bridge, responses, promptDone, ask, questionCallOf } = questionBridge({ questionTool: false })
    const parts = await ask()
    await promptDone
    expect(questionCallOf(parts)).toBeUndefined()
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("only agy's ask_question call is closed, and the question waits for other running tools", async () => {
    const { bridge, ask } = questionBridge({
      opens: (onUpdate, sid) => {
        onUpdate(sid, ASK_CALL)
        // Opened after ask_question, so "newest open call" alone would pick it.
        onUpdate(sid, RUN_CALL)
        setTimeout(() => {
          onUpdate(sid, {
            sessionUpdate: "tool_call_update",
            toolCallId: "run",
            status: "completed",
            rawOutput: "done",
          })
        }, 100)
      },
    })
    const parts = await ask()
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.isError])).toEqual([
      ["ask", false],
      ["run", false],
    ])
    expect(results[1].result).toBe("done")
    // The question is dispatched only after the other tool finished.
    const questionIndex = parts.findIndex((p) => p.type === "tool-call" && p.toolName === "question")
    expect(questionIndex).toBeGreaterThan(parts.indexOf(results[1]))
    await bridge.handleInterrupt(SESSION)
    await bridge.disposeAll()
  })

  test("an unrelated native tool is never settled when the elicitation arrives first", async () => {
    // Elicitation arrives before agy's ask_question tool_call update, so only an unrelated running tool is
    // visible. The bridge must not fabricate that tool's result; the question is still asked.
    const { bridge, responses, ask, questionCallOf } = questionBridge({
      opens: (onUpdate, sid) => onUpdate(sid, RUN_CALL),
    })
    const parts = await ask()
    expect(questionCallOf(parts)).toBeDefined()
    expect(parts.find((p) => p.type === "tool-result" && p.toolCallId === "run")).toBeUndefined()
    await bridge.disposeAll()
    // Never answered: the elicitation is cancelled, not invented.
    expect(responses).toEqual([{ action: "cancel" }])
  })
})
