// Permission policy for agy's `session/request_permission`.
// Never: auto-approve, or hand agy a standing grant (`allow_always`). agy only ever receives a one-time decision.
// Invariant: every request that is not our own `oc` relay is decided by OpenCode's permission system, which
// re-evaluates the user's rules each time. "Always allow" lives in OpenCode's rules (via `save`), not in agy.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AcpPermissionOutcome, AcpPermissionRequestParams } from "../acp/protocol.js"
import { type EditPreview, editPreview } from "./edit-preview.js"
import { analyzeCommand, hasShellDeny, type PermissionRule } from "./shell-requests.js"
import { firstString, mapNativeToolName, normalizeNativeToolInput } from "./tools.js"

/** The only two agy modes this plugin uses. `accept-edits` and `auto` would bypass OpenCode's rules. */
export type AgyMode = "default" | "plan"

export const modeForAgent = (agent: string | undefined): AgyMode => (agent === "plan" ? "plan" : "default")

/** The tool row a permission prompt belongs to, as OpenCode links its own prompts (`Permission.Source`). */
export interface PermissionSource {
  readonly type: "tool"
  readonly messageID: string
  readonly id: string
}

export interface PermissionAssertInput {
  readonly sessionID: string
  readonly agent: string
  readonly action: string
  readonly resources: readonly string[]
  readonly save: readonly string[]
  readonly metadata: Record<string, unknown>
  readonly source?: PermissionSource
}

export interface PermissionDeps {
  /** Rejects when the request is denied. */
  readonly assert: (input: PermissionAssertInput) => Promise<void>
  /** The diff shown with an edit request; defaults to reading the file (see edit-preview.ts). */
  readonly preview?: (toolCall: AcpPermissionRequestParams["toolCall"], cwd: string) => Promise<EditPreview | undefined>
  /** The OpenCode tool row showing agy's call, when it is stored; the prompt is then shown on that row. */
  readonly source?: (toolCallId: string) => Promise<PermissionSource | undefined>
  /**
   * The rules OpenCode builds its shell policy from (the agent's, then the session's), read only for a command its
   * scanner cannot analyze; undefined when they cannot be read, and such a command is then refused.
   */
  readonly shellRules?: () => Promise<readonly PermissionRule[] | undefined>
}

/** Prefix of tools exposed by our own Code Mode relay; OpenCode enforces permissions when the relayed tool runs. */
const RELAY_TOOL_PREFIX = "mcp_oc_"

/** An agy permission request expressed the way OpenCode's own tools ask, so the same rules govern both. */
export interface OpenCodeRequest {
  readonly action: string
  readonly resources: readonly string[]
  readonly save: readonly string[]
  /** A command OpenCode's scanner could not analyze, and why: refused when a shell deny rule exists (D22). */
  readonly unverifiable?: string
}

/**
 * Maps an agy tool call to OpenCode's own permission action and resources (as in OpenCode's core: `edit` for file
 * changes, `shell` for commands, `read`, `grep`, `glob`, `webfetch`), so a person's `permission` rules and saved
 * approvals apply to agy exactly as to OpenCode's tools. Paths inside the session directory are relative, as OpenCode
 * writes them; outside it they stay absolute. Kinds with no OpenCode counterpart keep a namespaced `antigravity.*`
 * action. Undefined means the request cannot be checked faithfully and must be refused.
 */
export function toOpenCodeRequest(params: AcpPermissionRequestParams, cwd: string): OpenCodeRequest | undefined {
  const call = params.toolCall
  const kind = kindOf(call)
  const paths = touchedPaths(call, kind, cwd)
  const resources = paths.map((p) => relativeToCwd(p, cwd))
  const inside = resources.filter((r) => !path.isAbsolute(r))
  const title = String(call?.title ?? call?.name ?? kind ?? "unknown")

  const ctx: RequestContext = { call, kind, resources, inside, title }
  // agy's web search shares the `search` kind with its code searches; only its tool name tells them apart.
  if (isWebSearch(call)) return webSearchRequest(ctx)
  switch (kind) {
    case "edit":
    case "delete":
    case "move":
      return editRequest(ctx)
    case "execute":
      return shellRequest(ctx, cwd)
    case "read":
      return readRequest(ctx)
    case "search":
      return { action: "grep", resources: resources.length > 0 ? resources : [title], save: [] }
    case "fetch":
      return { action: "webfetch", resources: [urlOf(call?.rawInput) ?? title], save: [] }
    default:
      return namespacedRequest(ctx)
  }
}

/** Kinds that change files: the file agy's own input names is asked about too (`touchedPaths`). */
const FILE_CHANGE_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"])

/**
 * The absolute paths a call touches: the locations agy reports, and for a file change also the file its own input
 * names, when that is a different file. OpenCode's own tools ask for the file they write; agy's request names its
 * locations, which could in principle differ from where the edit lands, so both are asked and every one must be
 * allowed. The same file under two spellings (`/tmp` and `/private/tmp`) is asked once.
 */
function touchedPaths(call: AcpPermissionRequestParams["toolCall"], kind: string, cwd: string): string[] {
  const located = (call?.locations ?? [])
    .map((loc) => loc?.path)
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .map((p) => absoluteIn(p, cwd))
  if (!FILE_CHANGE_KINDS.has(kind)) return located
  const raw = call?.rawInput ?? call?.args
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
  const named = firstString(input, ...EDIT_TARGET_KEYS)
  if (!named) return located
  const target = absoluteIn(named, cwd)
  const real = realLocation(target)
  return located.some((p) => p === target || realLocation(p) === real) ? located : [...located, target]
}

/** Where agy's file tools name the file they write (as `edit-preview.ts` reads them). */
const EDIT_TARGET_KEYS = ["TargetFile", "Path", "AbsolutePath", "filePath", "file_path"] as const

/** OpenCode's tool name for each of agy's, as kinds: what a call is when agy leaves `kind` out. */
const KIND_BY_TOOL: Readonly<Record<string, string>> = {
  bash: "execute",
  edit: "edit",
  write: "edit",
  read: "read",
  grep: "search",
  glob: "search",
  webfetch: "fetch",
}

/**
 * The call's ACP kind. agy sends one with every request seen so far; should it ever leave it out, a known tool is
 * still asked as what it is (a command as `shell`, a write as `edit`), never under an `antigravity.*` name that the
 * person's `shell` and `edit` rules would not reach.
 */
function kindOf(call: AcpPermissionRequestParams["toolCall"]): string {
  const given = String(call?.kind ?? "")
  if (given) return given
  return KIND_BY_TOOL[mapNativeToolName(String(call?.name ?? ""))] ?? ""
}

interface RequestContext {
  readonly call: AcpPermissionRequestParams["toolCall"]
  readonly kind: string
  readonly resources: readonly string[]
  readonly inside: readonly string[]
  readonly title: string
}

function editRequest({ resources, inside }: RequestContext): OpenCodeRequest | undefined {
  // A request that changes files must name what it touches: a rule cannot match a free-text title.
  if (resources.length === 0) return undefined
  // OpenCode's own "always allow" for edits inside the project saves `*`; outside it, only the exact paths.
  return { action: "edit", resources, save: inside.length === resources.length ? ["*"] : resources }
}

/**
 * A command, asked as OpenCode's shell tool asks (`core/src/shell/permissions.ts`, D22): each subcommand OpenCode's
 * scanner finds is a resource, so a rule matches every part (`git status; curl … | sh` is three checks, not one
 * string a `git *` rule would allow), and "always allow" saves OpenCode's own pattern for each (`git status *`).
 * A command the scanner cannot analyze is asked whole and never saved, as OpenCode does; `decidePermission` refuses it
 * when a shell deny rule exists. A request whose command cannot be read is refused: a rule cannot match its title.
 */
function shellRequest({ call }: RequestContext, cwd: string): OpenCodeRequest | undefined {
  const raw = call?.rawInput ?? call?.args
  const command = commandLine(raw)
  if (!command) return undefined
  const analysis = analyzeCommand(command, commandStart(raw, cwd))
  if (analysis.kind === "opaque") {
    return { action: "shell", resources: [command], save: [], unverifiable: analysis.reason }
  }
  // Nothing but declarations or folder changes (`cd x`): OpenCode asks no shell question then; the whole command is
  // still asked here, saving nothing, so nothing agy runs goes unasked.
  if (analysis.commands.length === 0) return { action: "shell", resources: [command], save: [] }
  return {
    action: "shell",
    resources: unique(analysis.commands.map((c) => c.resource)),
    save: unique(analysis.commands.map((c) => c.save)),
  }
}

/** Where a command starts: its `Cwd` (agy's field; `cwd` accepted too) against the session directory, else that. */
function commandStart(raw: unknown, cwd: string): string {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const given = typeof input.Cwd === "string" ? input.Cwd : typeof input.cwd === "string" ? input.cwd : undefined
  return given ? absoluteIn(expandHome(given) ?? given, cwd) : cwd
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

/**
 * agy's own web search (`search_web`), named so in the request. agy 1.5.25 never asks before one (F29, F34); should it
 * ever ask, the person's `websearch` rules decide it, never their `grep` rules. Only the tool name counts: a `search`
 * request without it is one of agy's code searches, as before.
 */
function isWebSearch(call: AcpPermissionRequestParams["toolCall"]): boolean {
  const name = String(call?.name ?? "")
  return name !== "" && mapNativeToolName(name) === "websearch"
}

/** Asked as OpenCode's own web search asks (`core/src/tool/plugin/websearch.ts`): the query, saving `*`. */
function webSearchRequest({ call, title }: RequestContext): OpenCodeRequest {
  const raw = call?.rawInput ?? call?.args
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
  return { action: "websearch", resources: [firstString(input, "query", "Query") ?? title], save: ["*"] }
}

function readRequest({ resources, title }: RequestContext): OpenCodeRequest {
  return resources.length > 0
    ? { action: "read", resources, save: resources }
    : { action: "read", resources: [title], save: [] }
}

function namespacedRequest({ call, kind, resources, title }: RequestContext): OpenCodeRequest {
  return {
    action: `antigravity.${kind || String(call?.name ?? "unknown")}`,
    resources: resources.length > 0 ? resources : [title],
    save: resources.length > 0 ? resources : [],
  }
}

/**
 * Relative to the session directory when the file really is inside it, else the absolute path as given (as OpenCode's
 * own tools name it, so a rule for `/etc/*` matches `/etc/hosts`). agy reports resolved paths (on macOS `/tmp/x` comes
 * back as `/private/tmp/x`), so the directory is compared in its resolved form too; and a path is judged by where it
 * really leads, so a symlink inside the project that points elsewhere counts as outside.
 */
function relativeToCwd(p: string, cwd: string): string {
  if (!path.isAbsolute(p) || !cwd) return p
  const realInside = insideRelative(realLocation(p), cwd)
  if (realInside === undefined) return p
  return insideRelative(p, cwd) ?? realInside
}

/** `p` relative to the session directory (or its resolved form) when inside it, else undefined. */
function insideRelative(p: string, cwd: string): string | undefined {
  for (const base of new Set([cwd, resolvedDir(cwd)])) {
    const rel = path.relative(base, p)
    if (rel === "") return "."
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel
  }
  return undefined
}

/** A path as given, made absolute against the session directory when relative. */
function absoluteIn(p: string, cwd: string): string {
  return path.isAbsolute(p) || !cwd ? path.normalize(p) : path.resolve(cwd, p)
}

/** Where `p` really leads: its nearest existing ancestor with symlinks resolved, the rest appended. */
function realLocation(p: string): string {
  const rest: string[] = []
  for (let dir = p; ; dir = path.dirname(dir)) {
    try {
      return path.join(fs.realpathSync(dir), ...rest)
    } catch {
      if (path.dirname(dir) === dir) return p
      rest.unshift(path.basename(dir))
    }
  }
}

const resolvedDirs = new Map<string, string>()

/**
 * `dir` with symlinks resolved, looked up once per directory. Resolved exactly as the paths compared with it
 * (`realLocation`), so a file inside a folder is inside it in resolved form too, even before the folder exists.
 */
function resolvedDir(dir: string): string {
  let resolved = resolvedDirs.get(dir)
  if (resolved === undefined) {
    resolved = realLocation(dir)
    resolvedDirs.set(dir, resolved)
  }
  return resolved
}

/** agy's shell tool carries the command as `CommandLine` (verified on agy 1.5.25); `command` is accepted too. */
function commandLine(raw: unknown): string | undefined {
  const r = raw as { readonly CommandLine?: unknown; readonly command?: unknown } | null | undefined
  const value = r?.CommandLine ?? r?.command
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function urlOf(raw: unknown): string | undefined {
  const r = raw as { readonly Url?: unknown; readonly url?: unknown } | null | undefined
  const value = r?.Url ?? r?.url
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** The tool names the relay serves this session (`McpToolDescriptor.name`, without agy's `mcp_oc_` prefix). */
export interface RelayToolNames {
  readonly has: (name: string) => boolean
}

/**
 * A request for one of our own relay's tools: agy names them `mcp_oc_<tool>` (verified on agy 1.5.25), and `<tool>`
 * must be one the relay serves this session. The prefix alone is not enough: an MCP server of the person's own in agy
 * named `oc` or `oc_<something>` gives its tools the same prefix, and those never pass through OpenCode, so they are
 * asked like any other agy tool.
 */
export function isRelayToolRequest(
  params: AcpPermissionRequestParams,
  relayTools: RelayToolNames | undefined,
): boolean {
  const name = String(params.toolCall?.name ?? "")
  return name.startsWith(RELAY_TOOL_PREFIX) && relayTools?.has(name.slice(RELAY_TOOL_PREFIX.length)) === true
}

/**
 * `agent` is the OpenCode agent that owns the turn. With no agent the rules cannot be evaluated, so the
 * request is refused rather than evaluated against a guessed agent.
 */
export async function decidePermission(
  deps: PermissionDeps,
  turn: {
    readonly sessionID: string
    readonly agent: string | undefined
    readonly cwd: string
    /** The tools the relay serves this session; without it no request counts as the relay's. */
    readonly relayTools?: RelayToolNames
  },
  params: AcpPermissionRequestParams,
): Promise<AcpPermissionOutcome> {
  const opts = params.options ?? []
  const allowOpt = opts.find((o) => o.kind === "allow_once")
  const denyOpt = opts.find((o) => o.kind === "reject_once")
  const allow = (): AcpPermissionOutcome =>
    allowOpt ? { outcome: "selected", optionId: allowOpt.optionId } : { outcome: "cancelled" }
  const deny = (): AcpPermissionOutcome =>
    denyOpt ? { outcome: "selected", optionId: denyOpt.optionId } : { outcome: "cancelled" }

  const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown")
  if (isRelayToolRequest(params, turn.relayTools)) return allow()

  const request = toOpenCodeRequest(params, turn.cwd)
  if (!request) return deny()
  if (!turn.agent) return deny()

  try {
    // As OpenCode's shell tool does: a command its scanner cannot analyze is refused when a shell deny rule exists,
    // because that rule cannot be matched against subcommands nobody found (D22). Rules that cannot be read refuse it.
    if (request.unverifiable !== undefined) {
      const rules = await deps.shellRules?.().catch(() => undefined)
      if (!rules || hasShellDeny(rules)) return deny()
    }
    const { preview, source, input } = await promptDetails(deps, params, request.action, turn.cwd)
    const shared = {
      sessionID: turn.sessionID,
      agent: turn.agent,
      ...(source ? { source } : {}),
    }
    const base = { tool: toolName, title: params.toolCall?.title, rawInput: params.toolCall?.rawInput }
    // As OpenCode's own tools do: a path outside the project is first asked as `external_directory` (D20), so a
    // person's rules for other directories govern agy too. Refusing it refuses the action.
    const external = externalDirectoryRequest(params, turn.cwd)
    if (external) {
      await deps.assert({
        ...shared,
        action: external.request.action,
        resources: external.request.resources,
        save: external.request.save,
        metadata: { ...base, parentDir: external.directory, filepath: external.target, input },
      })
    }
    await deps.assert({
      ...shared,
      action: request.action,
      resources: request.resources,
      save: request.save,
      metadata: {
        ...base,
        input,
        ...(preview ? { files: preview.files } : {}),
        // OpenCode's TUI prompt titles a fetch from `metadata.url` when it has no tool row to read.
        ...(request.action === "webfetch" && typeof input.url === "string" ? { url: input.url } : {}),
      },
    })
    return allow()
  } catch {
    return deny()
  }
}

/**
 * What the prompt shows, none of which changes what is decided: the diff of an edit (D19; a preview that fails is
 * left out), the tool row the prompt belongs to, and the action's fields in OpenCode's names.
 */
async function promptDetails(
  deps: PermissionDeps,
  params: AcpPermissionRequestParams,
  action: string,
  cwd: string,
): Promise<{
  readonly preview: EditPreview | undefined
  readonly source: PermissionSource | undefined
  readonly input: Record<string, unknown>
}> {
  const preview =
    action === "edit" ? await (deps.preview ?? editPreview)(params.toolCall, cwd).catch(() => undefined) : undefined
  const callId = params.toolCall?.toolCallId
  const source = callId && deps.source ? await deps.source(callId).catch(() => undefined) : undefined
  return { preview, source, input: { ...(preview?.input ?? displayInput(action, params)) } }
}

/**
 * The fields OpenCode's prompts show for an action, named as OpenCode's own tools name them (its desktop prompt lists
 * `metadata.input`): the command, the path, the pattern, the URL. agy's own field names stay in `rawInput`.
 */
function displayInput(action: string, params: AcpPermissionRequestParams): Record<string, unknown> {
  const call = params.toolCall
  const name = String(call?.name ?? call?.kind ?? "")
  const kind = typeof call?.kind === "string" ? call.kind : undefined
  const normalized = normalizeNativeToolInput(mapNativeToolName(name, kind), call?.rawInput ?? call?.args ?? {}, call)
  const fields = normalized && typeof normalized === "object" ? (normalized as Record<string, unknown>) : {}
  const keys = DISPLAY_KEYS[action] ?? []
  return Object.fromEntries(keys.flatMap((key) => (fields[key] === undefined ? [] : [[key, fields[key]]])))
}

const DISPLAY_KEYS: Readonly<Record<string, readonly string[]>> = {
  shell: ["command", "workdir", "description"],
  read: ["path", "offset", "limit"],
  edit: ["path", "oldString", "newString", "content"],
  grep: ["pattern", "path"],
  webfetch: ["url"],
  websearch: ["query"],
}

/**
 * The `external_directory` request OpenCode's own tools make before touching a path outside the project: for a file
 * agy reads or changes outside it, its folder (`<folder>/*`); for a command, its working directory and the folders
 * OpenCode's own scanner finds it working in (D20, D22). Undefined when everything stays inside the project.
 */
export function externalDirectoryRequest(
  params: AcpPermissionRequestParams,
  cwd: string,
): { readonly request: OpenCodeRequest; readonly directory: string; readonly target: string } | undefined {
  const call = params.toolCall
  const kind = kindOf(call)
  const command = kind === "execute" ? commandDirectories(call?.rawInput ?? call?.args, cwd) : undefined
  // A command OpenCode's scanner cannot analyze may reach any folder: only a rule allowing every folder settles it,
  // and it is never saved as a pattern, as OpenCode does.
  if (command?.unresolved) {
    return { request: { action: "external_directory", resources: ["*"], save: [] }, directory: "*", target: "*" }
  }
  const targets =
    command?.dirs.map((dir) => ({ dir, target: dir })) ??
    (["edit", "delete", "move", "read", "search"].includes(kind)
      ? touchedPaths(call, kind, cwd).map((p) => ({ dir: isDirectory(p) ? p : path.dirname(p), target: p }))
      : [])
  // The folder as given, unless it only looks inside the project and really leads out (a symlink): then where it leads.
  const outside = targets
    .filter(({ target }) => path.isAbsolute(relativeToCwd(target, cwd)))
    .map(({ dir, target }) => ({ dir: insideRelative(dir, cwd) === undefined ? dir : realLocation(dir), target }))
  if (outside.length === 0) return undefined
  const resources = [...new Set(outside.map(({ dir }) => path.join(dir, "*")))]
  return {
    request: { action: "external_directory", resources, save: resources },
    directory: outside[0].dir,
    target: outside[0].target,
  }
}

/**
 * The folders a command works in, as OpenCode's shell tool collects them (`core/src/shell/permissions.ts`): where it
 * starts (`Cwd`, else the session directory) and every folder OpenCode's scanner finds it working in. A command the
 * scanner cannot analyze, or one with no readable text, is `unresolved`: it may reach any folder.
 *
 * One step stricter than OpenCode: a folder change the scanner could not resolve (`cd $HOME`, `cd -`, ``cd `pwd` ``)
 * stays among its commands instead of its folders, and OpenCode then asks about no folder at all; here it is
 * `unresolved` too, as the plugin asked before it used OpenCode's scanner (D20).
 */
function commandDirectories(raw: unknown, cwd: string): { readonly dirs: string[]; readonly unresolved: boolean } {
  const command = commandLine(raw)
  const start = commandStart(raw, cwd)
  if (!command) return { dirs: [start], unresolved: true }
  const analysis = analyzeCommand(command, start)
  if (analysis.kind === "opaque") return { dirs: [start], unresolved: true }
  const unresolvedChange = analysis.commands.some((c) => UNRESOLVED_FOLDER_CHANGE.test(c.resource))
  return { dirs: [start, ...analysis.directories.map((dir) => absoluteIn(dir, start))], unresolved: unresolvedChange }
}

/** A folder change left among the scanner's commands: one whose target it could not resolve. */
const UNRESOLVED_FOLDER_CHANGE = /^(?:builtin\s+)?(?:cd|chdir|pushd|popd)(?:\s|$)/

/** `~` and `~/...` as the home folder; undefined for anything else. */
function expandHome(p: string): string | undefined {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : undefined
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}
