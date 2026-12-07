// agy's ask_question form, built from named questions in the shape `agy acp` 1.5.13 sends.
export interface AgyQuestionOption {
  readonly value: string
  readonly label: string
}

export type AgyQuestion =
  | {
      readonly key?: string
      readonly type: "single"
      readonly title: string
      readonly options: readonly AgyQuestionOption[]
    }
  | {
      readonly key?: string
      readonly type: "multi"
      readonly title: string
      readonly options: readonly AgyQuestionOption[]
    }
  | { readonly key: string; readonly type: "text"; readonly title: string }

export const singleChoiceQuestion = (title: string, options: readonly AgyQuestionOption[]): AgyQuestion => ({
  type: "single",
  title,
  options,
})

const multiSelectQuestion = (title: string, options: readonly AgyQuestionOption[]): AgyQuestion => ({
  type: "multi",
  title,
  options,
})

const freeFormQuestion = (title = "Anything else?", key = "q10_other"): AgyQuestion => ({
  key,
  type: "text",
  title,
})

function otherField(title: string) {
  return {
    type: "string",
    title: "Other",
    description: `Optional free-form answer to: ${title}`,
  }
}

/** agy's form shape, with Go's lexicographic property order (`q10_other` before `q2`). */
export function agyQuestionForm(options: { readonly questions: readonly AgyQuestion[]; readonly message?: string }) {
  const properties: Record<string, unknown> = {}
  options.questions.forEach((question, index) => {
    const key = question.key ?? `q${index + 1}`
    if (question.type === "text") {
      properties[key] = { type: "string", title: question.title }
      return
    }
    properties[key] =
      question.type === "single"
        ? {
            type: "string",
            title: question.title,
            oneOf: question.options.map((option) => ({ const: option.value, title: option.label })),
          }
        : {
            type: "array",
            title: question.title,
            items: { anyOf: question.options.map((option) => ({ const: option.value, title: option.label })) },
          }
    properties[`${key}_other`] = otherField(question.title)
  })
  return {
    mode: "form",
    message: options.message ?? `The agent has ${options.questions.length} questions.`,
    requestedSchema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(properties).sort(([left], [right]) => (left < right ? -1 : 1))),
    },
  }
}

export const AGY_QUESTION_FORM = agyQuestionForm({
  questions: [
    singleChoiceQuestion("What is your favorite color?", [
      { value: "1", label: "(Recommended) Blue" },
      { value: "2", label: "Red" },
    ]),
    multiSelectQuestion("Which pets?", [
      { value: "1", label: "Cat" },
      { value: "2", label: "Dog, small" },
    ]),
    freeFormQuestion("Anything else?", "q10_other"),
  ],
})
