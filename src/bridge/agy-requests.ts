import type {
  AcpElicitationRequestParams,
  AcpElicitationResponse,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
} from "../acp/protocol.js"
import { type BridgedQuestions, elicitationToQuestions, parseQuestionToolAnswers } from "../prompt/question-tool.js"
import { elicitationToForm, type QuestionForm } from "../prompt/questions.js"
import { askForm, type FormDeps } from "./forms.js"
import {
  decidePermission,
  isRelayToolRequest,
  type PermissionDeps,
  type PermissionSource,
  toOpenCodeRequest,
} from "./permissions.js"
import { relayQuestion } from "./relay-calls.js"
import type { BridgeSession } from "./session.js"
import type { PermissionRule } from "./shell-requests.js"
import { OPENCODE_QUESTION_TOOL } from "./tools.js"

/** Requests agy sends to the person: permission before an action, and questions (`ask_question`). */

/** What answering agy's requests needs from the session manager. */
export interface AgyRequestDeps {
  /** OpenCode's own permission check; rejects when denied, and stops waiting when `signal` aborts. */
  readonly assertPermission: (input: Parameters<PermissionDeps["assert"]>[0], signal: AbortSignal) => Promise<void>
  /** Answers "reject" to the session's pending OpenCode permission prompt whose metadata `isOurs`, if it is shown. */
  readonly withdrawPermission: (sessionID: string, isOurs: (metadata: unknown) => boolean) => Promise<void>
  /** Non-fatal diagnostic; never logs prompt or file contents. */
  readonly diag: (s: BridgeSession, message: string, err?: unknown, meta?: Record<string, unknown>) => void
  /** OpenCode's form API, when this OpenCode has one. */
  readonly formDeps: () => FormDeps | undefined
  /** The `metadata` OpenCode stored with a completed tool call of the session, if it can be read. */
  readonly storedToolMetadata: (sessionID: string, toolCallId: string) => Promise<unknown>
  /** The stored OpenCode tool row of agy's call, so its permission prompt shows on that row; undefined if not found. */
  readonly toolSource?: (sessionID: string, toolCallId: string) => Promise<PermissionSource | undefined>
  /** The agent's and the session's permission rules, as OpenCode's shell tool reads them (D22); may reject. */
  readonly shellRules?: (sessionID: string, agent: string) => Promise<readonly PermissionRule[]>
}

/** Metadata key marking the OpenCode permission prompt the plugin opened, so it can withdraw exactly that one. */
const ASK_MARKER = "antigravityAsk"

/**
 * agy asks before an action: decided by OpenCode's rules, one-time decisions only. A call agy asked about is marked,
 * so a guarded action that ran without asking can be pointed out at the end of the turn.
 *
 * When the turn ends first (Esc), agy is answered `cancelled` at once, as ACP requires, and the OpenCode prompt is
 * withdrawn: answered "reject" if it is shown, and no longer waited for if it is still being evaluated. A late answer
 * to it can never reach agy.
 */
export function answerPermissionRequest(
  deps: AgyRequestDeps,
  s: BridgeSession,
  params: AcpPermissionRequestParams,
): Promise<AcpPermissionOutcome> {
  const callId = params.toolCall?.toolCallId
  if (callId && s.activeTurn) {
    const guarded = s.activeTurn.guards.get(callId)
    if (guarded) guarded.asked = true
    else s.activeTurn.guards.set(callId, { asked: true })
  }
  // Read once, so the decision and the log line below judge the request against the same tool list.
  const relayTools = s.contextSnapshot?.mcpSafeToOriginal
  const turnEnded = new AbortController()
  const stopWaiting = new AbortController()
  const marker = crypto.randomUUID()
  s.openPermissions.add(turnEnded)
  const cancelled = new Promise<AcpPermissionOutcome>((resolve) => {
    turnEnded.signal.addEventListener(
      "abort",
      () => {
        resolve({ outcome: "cancelled" })
        // Withdraw a shown prompt first: once the wait is interrupted, OpenCode forgets the ask without telling its UI.
        void deps
          .withdrawPermission(s.sessionID, (metadata) => (metadata as Record<string, unknown>)?.[ASK_MARKER] === marker)
          .catch((err) => deps.diag(s, "could not withdraw a permission prompt after the turn ended", err))
          .finally(() => stopWaiting.abort())
      },
      { once: true },
    )
  })
  const decided = decidePermission(
    {
      assert: (input) =>
        deps.assertPermission({ ...input, metadata: { ...input.metadata, [ASK_MARKER]: marker } }, stopWaiting.signal),
      ...(deps.toolSource
        ? { source: (toolCallId: string) => deps.toolSource?.(s.sessionID, toolCallId) ?? Promise.resolve(undefined) }
        : {}),
      shellRules: async () => {
        const agent = s.contextSnapshot?.agent
        if (!agent || !deps.shellRules) return undefined
        try {
          return await deps.shellRules(s.sessionID, agent)
        } catch (err) {
          deps.diag(s, "could not read the permission rules for a command OpenCode cannot analyze; refused", err)
          return undefined
        }
      },
    },
    { sessionID: s.sessionID, agent: s.contextSnapshot?.agent, cwd: s.cwd, relayTools },
    params,
  )
  return Promise.race([decided, cancelled])
    .finally(() => s.openPermissions.delete(turnEnded))
    .then((outcome) => {
      if (!s.contextSnapshot?.agent) deps.diag(s, "permission refused: no OpenCode agent known for this session")
      // Action and decision only: never the command, path or input.
      // Our own relay's tools are not checked here (OpenCode checks them when they run); say so instead of naming
      // an action that was never asked.
      const action = isRelayToolRequest(params, relayTools)
        ? "relay (checked by OpenCode when the tool runs)"
        : (toOpenCodeRequest(params, s.cwd)?.action ?? "refused-unnamed")
      const decision = outcome.outcome === "selected" ? outcome.optionId : "cancelled"
      deps.diag(s, "agy asked permission", undefined, { action, decision })
      return outcome
    })
}

/**
 * agy asks the person something (its `ask_question`): shown as an OpenCode form, answered back over ACP. agy keeps
 * its own question tool call open and closes it itself once answered. Esc on the turn cancels the form.
 */
export async function answerElicitation(
  deps: AgyRequestDeps,
  s: BridgeSession,
  params: AcpElicitationRequestParams,
): Promise<AcpElicitationResponse> {
  let form: QuestionForm | undefined
  try {
    form = elicitationToForm(params)
  } catch (err) {
    deps.diag(s, "agy question: could not read the form", err)
    return { action: "cancel" }
  }
  if (!form) {
    deps.diag(s, "agy question: declined a form OpenCode cannot show", undefined, { mode: params.mode })
    return { action: "decline" }
  }
  // WORKAROUND (D13): prefer OpenCode's question tool, which shows live; the form below is the intended route.
  if (s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
    const bridged = elicitationToQuestions(params)
    if (bridged) return askThroughQuestionTool(deps, s, bridged, params.toolCallId)
  }
  const formDeps = deps.formDeps()
  if (!formDeps) {
    deps.diag(s, "agy question: this OpenCode has no form API (2.4.5+ needed)")
    return { action: "cancel" }
  }
  const abort = new AbortController()
  s.openForms.add(abort)
  try {
    const answer = await askForm(
      formDeps,
      {
        sessionID: s.sessionID,
        title: form.title,
        fields: form.fields,
        metadata: { kind: "acp-elicitation", source: "antigravity" },
      },
      abort.signal,
    )
    const content = answer ? form.toContent(answer) : undefined
    if (!content) return { action: "cancel" }
    return { action: "accept", content }
  } finally {
    s.openForms.delete(abort)
  }
}

/**
 * WORKAROUND (D13): asks through OpenCode's own `question` tool, which shows live in the TUI, by emitting it as a
 * tool call in the running turn. Resolves with one answer list per question, or a cancel when dismissed.
 */
async function askThroughQuestionTool(
  deps: AgyRequestDeps,
  s: BridgeSession,
  bridged: BridgedQuestions,
  toolCallIdHint: string | undefined,
): Promise<AcpElicitationResponse> {
  const turn = s.activeTurn
  if (!turn) return { action: "cancel" }
  const asked = relayQuestion(turn, bridged.questions, toolCallIdHint)
  const result = await asked.result
  if (result.isError) return { action: "cancel" }
  // The answers OpenCode stored with the call (`metadata.answers`), as its question tool returns them; the
  // model-facing sentence is read only when they cannot be.
  const stored = await deps.storedToolMetadata(s.sessionID, asked.toolCallId).catch(() => undefined)
  const answers =
    storedAnswers(stored, bridged.questions.length) ??
    parseQuestionToolAnswers(result.content.map((c) => c.text).join("\n"), bridged.questions)
  if (!answers) {
    deps.diag(s, "agy question: could not read OpenCode's question tool answer (its wording may have changed)")
    return { action: "cancel" }
  }
  const content = bridged.respond(answers)
  return content ? { action: "accept", content } : { action: "cancel" }
}

/** `metadata.answers` of OpenCode's question tool: one list of chosen labels or typed text per question. */
function storedAnswers(metadata: unknown, questionCount: number): string[][] | undefined {
  const answers = (metadata as { readonly answers?: unknown } | null | undefined)?.answers
  if (!Array.isArray(answers) || answers.length !== questionCount) return undefined
  const valid = answers.every((a) => Array.isArray(a) && a.every((v) => typeof v === "string"))
  return valid ? (answers as string[][]) : undefined
}
