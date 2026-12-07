// Bridges agy's ask_question elicitation to OpenCode's own question tool: it names the questions, maps option
// labels to the values agy expects, and reads the answers back. Never asks a question agy did not ask, and never
// hands agy an empty answer set (a blank form cancels).
// Invariants: questions follow agy's numeric qN order; option labels are unique because OpenCode identifies an
// answer by its label; typed text is carried under qN_other.
import type { AcpElicitationRequestParams } from "../acp/protocol.js"

/**
 * One question in the shape OpenCode's `question` tool accepts: a header, the question text, the options a person
 * can pick, and whether more than one may be picked. A question without options takes typed text only.
 */
export interface OpenCodeQuestion {
  readonly question: string
  readonly header: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
  readonly multiple?: boolean
}

/** agy's answer payload: option values under `qN`, typed text under `qN_other`. */
type AcpElicitationContent = Record<string, string | string[]>

export interface BridgedQuestions {
  readonly questions: readonly OpenCodeQuestion[]
  /**
   * Turns the answers OpenCode collected (labels and typed text, per question, in order) back into elicitation
   * content. `undefined` means nothing was answered, so the caller cancels instead of sending agy an empty payload
   * that fails its own schema.
   */
  readonly respond: (answers: ReadonlyArray<readonly string[] | undefined>) => AcpElicitationContent | undefined
}

/** One selectable answer: the label a person sees in OpenCode, and the value agy expects for it. */
interface Option {
  readonly label: string
  readonly value: string
}

/** One question of the form, keyed the way agy names its fields. */
interface Field {
  readonly number: number
  readonly options: readonly Option[]
  /** Present for a question that takes typed text (`qN_other`). */
  readonly textKey?: string
  readonly choiceKey?: string
  readonly text: string
  readonly multiple: boolean
}

/** agy's field names: `qN` for the picked option(s), `qN_other` for typed text. */
const FIELD_NAME = /^q(\d+)(_other)?$/

const ANSWER_HEAD = "User has answered your questions: "
const ANSWER_TAIL = ". You can now continue with the user's answers in mind."
const NOT_ANSWERED = "Unanswered"

type Json = Readonly<Record<string, unknown>>

/**
 * The questions an `ask_question` elicitation asks, ready for OpenCode's question tool, plus the way back.
 * `undefined` for any other kind of elicitation (a URL prompt, a schema without `qN` fields).
 */
export function elicitationToQuestions(params: AcpElicitationRequestParams): BridgedQuestions | undefined {
  if (params.mode !== undefined && params.mode !== "form") return undefined
  const properties = jsonObject(jsonObject(params.requestedSchema)?.properties)
  if (!properties) return undefined

  const fields: Field[] = []
  for (const group of groupFields(properties)) {
    const field = fieldFromGroup(group)
    if (!field) return undefined
    fields.push(field)
  }
  if (fields.length === 0) return undefined

  return {
    questions: fields.map((field, index) => ({
      header: fields.length > 1 ? `Question ${index + 1}` : "Question",
      question: field.text,
      options: field.options.map((option) => ({ label: option.label, description: "" })),
      ...(field.multiple ? { multiple: true } : {}),
    })),
    respond: (answers) => {
      const content: AcpElicitationContent = {}
      fields.forEach((field, index) => {
        const { picked, typed } = pickAnswers(field, answers[index] ?? [])
        if (picked.length > 0 && field.choiceKey) content[field.choiceKey] = field.multiple ? picked : picked[0]
        if (typed.length > 0 && field.textKey) content[field.textKey] = typed.join(", ")
      })
      // Every question left blank: cancel. OpenCode treats `{}` as an answer, agy does not.
      return Object.keys(content).length > 0 ? content : undefined
    },
  }
}

/** Reads `qN` / `qN_other` fields into their per-question groups, in numeric order (`q2` before `q10`). */
function groupFields(properties: Json): Array<{ number: number; choice?: Json; other?: Json }> {
  const groups = new Map<number, { number: number; choice?: Json; other?: Json }>()
  for (const [name, value] of Object.entries(properties)) {
    const parts = FIELD_NAME.exec(name)
    const field = jsonObject(value)
    // Anything else in the schema is metadata: skip it rather than declining the whole form.
    if (!parts || !field) continue
    const number = Number(parts[1])
    const group = groups.get(number) ?? { number }
    if (parts[2]) group.other = field
    else group.choice = field
    groups.set(number, group)
  }
  return [...groups.values()].sort((left, right) => left.number - right.number)
}

/** One group as a question, or `undefined` when it is not a shape OpenCode can put in its question tool. */
function fieldFromGroup(group: { number: number; choice?: Json; other?: Json }): Field | undefined {
  const { number, choice, other } = group
  const textKey = other?.type === "string" ? `q${number}_other` : undefined
  if (!choice) {
    if (!textKey) return undefined
    return { number, options: [], textKey, text: trimmedText(other?.title) ?? textKey, multiple: false }
  }
  const multiple = choice.type === "array"
  if (!multiple && choice.type !== "string") return undefined
  // agy sends `oneOf` for a single choice and `anyOf` inside `items` for a multiple one; accept either in both places.
  const variants = multiple ? jsonObject(choice.items) : choice
  const options = optionsOf(Array.isArray(variants?.oneOf) ? variants.oneOf : variants?.anyOf)
  if (!options) return undefined
  return {
    number,
    options,
    choiceKey: `q${number}`,
    ...(textKey ? { textKey } : {}),
    text: trimmedText(choice.title) ?? `q${number}`,
    multiple,
  }
}

/**
 * Picks the option list out of one schema variant: `oneOf` for a single choice, `anyOf` (inside `items`) for a
 * multiple choice. `undefined` when the shape is not the one agy sends.
 */
function optionsOf(variants: unknown): Option[] | undefined {
  if (!Array.isArray(variants) || variants.length === 0) return undefined
  const options: Option[] = []
  const used = new Set<string>()
  for (const variant of variants) {
    const entry = jsonObject(variant)
    if (typeof entry?.const !== "string") return undefined
    // OpenCode identifies an answer by its label, so labels must differ; repeated ones get a counter.
    let label = trimmedText(entry.title) ?? entry.const
    for (let n = 2; used.has(label); n++) label = `${label} (${n})`
    used.add(label)
    options.push({ label, value: entry.const })
  }
  return options
}

/**
 * Reads OpenCode's model-facing answer sentence back into one answer list per question:
 * `User has answered your questions: "Q1"="a, b", "Q2"="c". You can now ...`.
 * The known questions bound each value; `undefined` when a value cannot be located.
 */
export function parseQuestionToolAnswers(
  text: string,
  questions: readonly OpenCodeQuestion[],
): Array<string[] | undefined> | undefined {
  if (!text.startsWith(ANSWER_HEAD) || !text.endsWith(ANSWER_TAIL)) return undefined
  const body = text.slice(ANSWER_HEAD.length, text.length - ANSWER_TAIL.length)
  const answers: Array<string[] | undefined> = []
  let at = 0
  for (let index = 0; index < questions.length; index++) {
    const start = valueStart(body, at, questions[index].question)
    if (start === undefined) return undefined
    const last = index === questions.length - 1
    let end: number | undefined
    if (last) {
      // The sentence's own closing quote ends the last value.
      end = body.endsWith('"') && body.length - 1 >= start ? body.length - 1 : undefined
    } else {
      end = separatorStart(body, start, questions[index + 1].question)
    }
    if (end === undefined) return undefined
    answers.push(splitValue(body.slice(start, end), questions[index]))
    at = last ? end : end + 3
  }
  return answers
}

/** Sorts one question's answers into picked option values and typed text (in the order given). */
function pickAnswers(field: Field, answers: readonly string[]): { picked: string[]; typed: string[] } {
  const picked: string[] = []
  const typed: string[] = []
  for (const answer of answers) {
    const option = field.options.find((candidate) => candidate.label === answer)
    if (option) picked.push(option.value)
    else if (answer.trim()) typed.push(answer)
  }
  return { picked, typed }
}

/** Undoes the escaping OpenCode applies to quotes, for comparing a title that contains them. */
function unescapeQuotes(text: string): string {
  return text.replace(/\\"/g, '"').replace(/^"/, "").replace(/"$/, "")
}

/** Where one answer's value starts, just past its `"<question>"="` head. */
function valueStart(body: string, at: number, question: string): number | undefined {
  const head = `"${question}"="`
  if (body.startsWith(head, at)) return at + head.length
  // A title whose quotes OpenCode escaped: compare the unescaped head instead.
  const equalsQuote = body.indexOf('="', at)
  if (equalsQuote < 0) return undefined
  return unescapeQuotes(body.slice(at, equalsQuote + 1)) === question ? equalsQuote + 2 : undefined
}

/** Where the `", "<next question>"="` separator before the next question starts. */
function separatorStart(body: string, from: number, nextQuestion: string): number | undefined {
  const literal = `", "${nextQuestion}"="`
  const exact = body.indexOf(literal, from)
  if (exact >= 0) return exact
  // Titles with escaped quotes: walk the separators and compare each dequoted head.
  for (let at = body.indexOf('", "', from); at >= 0; at = body.indexOf('", "', at + 1)) {
    const equalsQuote = body.indexOf('="', at + 3)
    if (equalsQuote < 0) return undefined
    if (unescapeQuotes(body.slice(at + 3, equalsQuote + 1)) === nextQuestion) return at
  }
  return undefined
}

/**
 * One question's value as individual answers. OpenCode joins them with ", ", and a label may itself contain ", ",
 * so known labels are matched longest-first at each position and anything in between stays typed text.
 */
function splitValue(raw: string, question: OpenCodeQuestion): string[] {
  const labels = question.options.map((option) => option.label)
  if (labels.includes(raw)) return [raw]
  if (!raw || raw === NOT_ANSWERED) return []
  if (!question.multiple) return [raw]

  return splitMultiple(raw, labels)
}

/** Multi-select value: known labels (longest first) are answers, whatever lies between them is typed text. */
function splitMultiple(raw: string, labels: readonly string[]): string[] {
  const longestFirst = [...new Set(labels)].sort((left, right) => right.length - left.length)
  const pieces: string[] = []
  let at = 0
  let typedFrom = -1
  const flushTyped = (upto: number) => {
    if (typedFrom < 0) return
    const text = raw.slice(typedFrom, upto)
    if (text) pieces.push(text)
    typedFrom = -1
  }
  while (at < raw.length) {
    const label = longestFirst.find((candidate) => matchesAt(raw, at, candidate))
    if (label) {
      flushTyped(at > 0 ? at - 2 : at)
      pieces.push(label)
      at += label.length
      if (raw.startsWith(", ", at)) at += 2
      continue
    }
    if (typedFrom < 0) typedFrom = at
    const separator = raw.indexOf(", ", at)
    at = separator < 0 ? raw.length : separator + 2
  }
  flushTyped(raw.length)
  return pieces
}

/** Whether `label` sits at `at` as a whole answer, i.e. followed by the next separator or the end. */
function matchesAt(raw: string, at: number, label: string): boolean {
  if (!raw.startsWith(label, at)) return false
  const after = at + label.length
  return after === raw.length || raw.startsWith(", ", after)
}

function jsonObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined
}

function trimmedText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}
