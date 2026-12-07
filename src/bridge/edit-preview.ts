// Purpose: shows what an agy edit will change before the person allows it: the file as it is, the edit agy asks for
// applied in memory, and the difference as OpenCode's own patch (the one its permission prompt draws as a diff).
// Never: writes a file, guesses where an edit goes (a change that does not apply cleanly gets no preview), or holds a
// large file in memory.
// Invariants: a preview is display only; the permission request, its rules and agy's edit are the same with or without
// one.
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { formatPatch, structuredPatch } from "diff"
import type { AcpPermissionRequestParams } from "../acp/protocol.js"
import { firstString } from "./tools.js"

/** Files above this size are not read for a preview. */
const MAX_PREVIEW_BYTES = 1024 * 1024

/** One file's change in OpenCode's own shape (`FileDiff.Info`), as its edit tool reports it. */
export interface FileDiff {
  readonly file: string
  readonly patch: string
  readonly status: "added" | "modified"
  readonly additions: number
  readonly deletions: number
}

export interface EditPreview {
  /** What OpenCode's TUI permission prompt draws as a diff. */
  readonly files: readonly FileDiff[]
  /** The edit in the field names of OpenCode's edit and write tools; OpenCode's desktop prompt lists these. */
  readonly input: Readonly<Record<string, unknown>>
}

interface Replacement {
  readonly oldString: string
  readonly newString: string
}

/** Reads a file's text, `""` when it does not exist yet, or undefined when it cannot or should not be read. */
export type ReadText = (file: string) => Promise<string | undefined>

/** The preview of an agy file edit or write, or undefined when it cannot be shown faithfully. */
export async function editPreview(
  toolCall: AcpPermissionRequestParams["toolCall"],
  cwd: string,
  read: ReadText = readTextCapped,
): Promise<EditPreview | undefined> {
  const args = asRecord(toolCall?.rawInput ?? toolCall?.args)
  // The file the permission is asked for (agy's reported location) is the file shown. When agy's own input names a
  // different one, the preview could show something other than what is allowed: none is shown then.
  const named = firstString(args, "TargetFile", "Path", "AbsolutePath", "filePath", "file_path")
  const located = locationPath(toolCall)
  if (named && located && path.isAbsolute(named) && resolvedPath(named) !== resolvedPath(located)) return undefined
  const file = located ?? named
  if (!args || !file || !path.isAbsolute(file)) return undefined
  const shown = displayPath(file, cwd)

  const content = rawString(args, "CodeContent", "Content", "content")
  if (content !== undefined) {
    const before = await read(file)
    if (before === undefined) return undefined
    return { files: [fileDiff(shown, before, content)], input: { path: shown, content } }
  }

  const replacements = replacementsOf(args)
  if (replacements.length === 0) return undefined
  const before = await read(file)
  if (!before) return undefined
  const replaceAll = args.AllowMultiple === true || args.replace_all === true || args.replaceAll === true
  const after = applyReplacements(before, replacements, replaceAll)
  if (after === undefined) return undefined
  return {
    files: [fileDiff(shown, before, after)],
    input:
      replacements.length === 1
        ? { path: shown, ...replacements[0] }
        : { path: shown, edits: replacements.map((r) => ({ oldString: r.oldString, newString: r.newString })) },
  }
}

/** Every change agy's edit asks for: a list of chunks (`Edits`, `ReplacementChunks`) or one top-level pair. */
function replacementsOf(args: Record<string, unknown>): Replacement[] {
  const listed = ["Edits", "ReplacementChunks", "chunks", "edits"]
    .map((key) => args[key])
    .find((value): value is unknown[] => Array.isArray(value))
  const chunks = listed ? listed.map(asRecord) : [args]
  const replacements = chunks.map((chunk) => {
    const oldString = rawString(chunk, "TargetContent", "Target", "old_string", "oldString")
    const newString = rawString(chunk, "ReplacementContent", "Replacement", "new_string", "newString")
    return oldString && newString !== undefined ? { oldString, newString } : undefined
  })
  // One chunk agy's preview cannot read makes the whole preview unfaithful.
  return replacements.every((r): r is Replacement => r !== undefined) ? replacements : []
}

/** Applies each change in order. A target that is missing, or found more than once without `replaceAll`, fails. */
function applyReplacements(
  text: string,
  replacements: readonly Replacement[],
  replaceAll: boolean,
): string | undefined {
  let current = text
  for (const { oldString, newString } of replacements) {
    const first = current.indexOf(oldString)
    if (first === -1) return undefined
    if (replaceAll) {
      current = current.split(oldString).join(newString)
      continue
    }
    if (current.indexOf(oldString, first + oldString.length) !== -1) return undefined
    current = current.slice(0, first) + newString + current.slice(first + oldString.length)
  }
  return current
}

/** OpenCode's `fileDiff` (`core/src/tool/plugin/file-diff.ts`): the same patch format its own tools produce. */
function fileDiff(file: string, before: string, after: string): FileDiff {
  const patch = structuredPatch(file, file, before, after)
  let additions = 0
  let deletions = 0
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line[0] === "+") additions++
      else if (line[0] === "-") deletions++
    }
  }
  return { file, patch: formatPatch(patch), status: before === "" ? "added" : "modified", additions, deletions }
}

async function readTextCapped(file: string): Promise<string | undefined> {
  try {
    const stat = await fsp.stat(file)
    if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) return undefined
    return await fsp.readFile(file, "utf8")
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "" : undefined
  }
}

/** Relative inside the session directory, as OpenCode shows paths; absolute outside it. */
function displayPath(file: string, cwd: string): string {
  if (!cwd) return file
  const rel = path.relative(cwd, file)
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? file : rel
}

/** `p` with symlinks resolved (its folder's, for a file that does not exist yet); as given when neither resolves. */
function resolvedPath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(p)), path.basename(p))
    } catch {
      return path.normalize(p)
    }
  }
}

function locationPath(toolCall: AcpPermissionRequestParams["toolCall"]): string | undefined {
  const located = toolCall?.locations?.[0]?.path
  return typeof located === "string" && located.length > 0 ? located : undefined
}

/** A string field as is (empty allowed: an edit may delete text); `firstString` skips empty ones. */
function rawString(record: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record?.[key]
    if (typeof value === "string") return value
  }
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}
