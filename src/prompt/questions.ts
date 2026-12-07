// agy's questions (ACP `elicitation/create`, form mode) as OpenCode form fields, and the answers back.
// Never: invents an answer. An empty or dismissed form becomes "cancel", never an accepted empty payload.
// The field mapping mirrors OpenCode's own MCP elicitation mapping (core/src/mcp/index.ts, `toElicitationField`), so
// agy's questions look like any other question OpenCode asks. One addition: agy pairs a choice `qN` with an optional
// typed answer `qN_other`; they become a single choice field that also accepts typed text.
import type { AcpElicitationRequestParams } from "../acp/protocol.js"

interface QuestionOption {
  readonly value: string
  readonly label: string
  readonly description?: string
}

/** Structurally OpenCode's `Form.Field` (string, number, integer, boolean or multiselect). */
interface QuestionField {
  readonly key: string
  readonly type: "string" | "number" | "integer" | "boolean" | "multiselect"
  readonly title?: string
  readonly description?: string
  readonly required?: boolean
  readonly [extra: string]: unknown
}

type QuestionAnswer = Readonly<Record<string, string | number | boolean | readonly string[]>>
type ElicitationContent = Record<string, string | number | boolean | string[]>

export interface QuestionForm {
  readonly title: string
  readonly fields: readonly QuestionField[]
  /** Elicitation content for an answer, or undefined when nothing was answered (the caller then cancels). */
  readonly toContent: (answer: QuestionAnswer) => ElicitationContent | undefined
}

type Schema = Record<string, unknown>

const asSchema = (value: unknown): Schema | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Schema) : undefined

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined

/** Some servers emit machine titles such as "string with format email"; OpenCode prefers description or key. */
const MACHINE_TITLE = /^(boolean|string|number|integer|array|object)(\s+with\b.*|\s+in\b.*)?$/i

function baseOf(key: string, property: Schema, required: boolean) {
  const rawTitle = text(property.title)
  const description = text(property.description)
  const title = rawTitle && !MACHINE_TITLE.test(rawTitle) ? rawTitle : (description ?? key)
  return {
    key,
    title,
    ...(description && description !== title ? { description } : {}),
    ...(required ? { required: true } : {}),
  }
}

/** `oneOf`/`anyOf` of `{ const, title }`, or `enum` (+ `enumNames`). Undefined when the schema has no choices. */
function optionsOf(schema: Schema | undefined): QuestionOption[] | undefined {
  if (!schema) return undefined
  const variants = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined
  if (variants) {
    const options: QuestionOption[] = []
    for (const variant of variants) {
      const v = asSchema(variant)
      if (typeof v?.const !== "string") return undefined
      options.push({ value: v.const, label: text(v.title) ?? v.const })
    }
    return options
  }
  if (Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === "string")) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : []
    return (schema.enum as string[]).map((value, i) => ({ value, label: text(names[i]) ?? value }))
  }
  return undefined
}

/** One schema property as a form field, as OpenCode maps MCP elicitations. Undefined for unsupported types. */
function toField(key: string, property: Schema, required: boolean): QuestionField | undefined {
  const base = baseOf(key, property, required)
  switch (property.type) {
    case "boolean":
      return {
        ...base,
        type: "boolean",
        ...(typeof property.default === "boolean" ? { default: property.default } : {}),
      }
    case "number":
    case "integer":
      return {
        ...base,
        type: property.type,
        ...(typeof property.minimum === "number" ? { minimum: property.minimum } : {}),
        ...(typeof property.maximum === "number" ? { maximum: property.maximum } : {}),
        ...(typeof property.default === "number" ? { default: property.default } : {}),
      }
    case "array": {
      const options = optionsOf(asSchema(property.items))
      if (!options) return undefined
      return { ...base, type: "multiselect", options, custom: false }
    }
    case "string": {
      const options = optionsOf(property)
      return {
        ...base,
        type: "string",
        ...(options ? { options, custom: false } : {}),
        ...(typeof property.default === "string" ? { default: property.default } : {}),
      }
    }
    default:
      return undefined
  }
}

/** agy names a choice `qN` and its optional typed answer `qN_other`. */
const AGY_OTHER = /^(q\d+)_other$/

/**
 * Converts an elicitation request into an OpenCode form. Undefined when it cannot be asked faithfully (URL mode, no
 * properties, or a property type a form cannot represent): the caller then declines instead of guessing.
 */
export function elicitationToForm(params: AcpElicitationRequestParams): QuestionForm | undefined {
  if (params.mode !== undefined && params.mode !== "form") return undefined
  const schema = asSchema(params.requestedSchema)
  const properties = asSchema(schema?.properties)
  if (!properties) return undefined
  const required = new Set(Array.isArray(schema?.required) ? (schema.required as unknown[]).map(String) : [])

  // Natural order: agy serializes `q10` before `q2`.
  const keys = Object.keys(properties).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const fields: QuestionField[] = []
  /** Merged agy pairs: choice key -> typed-answer key. */
  const merged = new Map<string, string>()
  for (const key of keys) {
    const property = asSchema(properties[key])
    if (!property) return undefined
    const other = AGY_OTHER.exec(key)
    const choiceKey = other?.[1]
    if (choiceKey && properties[choiceKey] !== undefined && property.type === "string") {
      merged.set(choiceKey, key)
      continue
    }
    const field = toField(key, property, required.has(key))
    if (!field) return undefined
    fields.push(field)
  }
  if (fields.length === 0) return undefined

  // A choice with a typed alternative accepts free text in the same field (OpenCode's `custom`).
  const finalFields = fields.map((field) =>
    merged.has(field.key) && (field.type === "string" || field.type === "multiselect")
      ? { ...field, custom: true }
      : field,
  )
  const optionValues = new Map(
    finalFields.map((f) => [f.key, new Set(((f.options as QuestionOption[] | undefined) ?? []).map((o) => o.value))]),
  )

  return {
    title: text(params.message) ?? "Antigravity is asking",
    fields: finalFields,
    toContent: (answer) => {
      const content: ElicitationContent = {}
      for (const field of finalFields) {
        const value = answer[field.key]
        if (value === undefined || value === "") continue
        const known = optionValues.get(field.key) ?? new Set<string>()
        assignAnswer(content, field.key, value, merged.get(field.key), known)
      }
      return Object.keys(content).length > 0 ? content : undefined
    },
  }
}

/**
 * Writes one answer into `content`. Fields paired with an "other" key split their value:
 * known option values stay on the field, free-typed text moves to the paired key.
 */
function assignAnswer(
  content: ElicitationContent,
  key: string,
  value: QuestionAnswer[string],
  otherKey: string | undefined,
  known: ReadonlySet<string>,
): void {
  if (otherKey && typeof value === "string") {
    content[known.has(value) ? key : otherKey] = value
    return
  }
  if (otherKey && Array.isArray(value)) {
    const picked = value.filter((v) => known.has(v))
    const typed = value.filter((v) => !known.has(v) && v.trim())
    if (picked.length > 0) content[key] = picked
    if (typed.length > 0) content[otherKey] = typed.join(", ")
    return
  }
  content[key] = Array.isArray(value) ? [...value] : (value as string | number | boolean)
}
