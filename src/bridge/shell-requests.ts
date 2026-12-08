// Purpose: reads agy's commands the way OpenCode's own shell tool does (D22), with OpenCode's own scanner, so a
// person's `shell` and `external_directory` rules mean the same for agy as for OpenCode.
// Never: checks a command line as one string when it can be split, or treats a command the scanner cannot analyze
// as checked against a deny rule.
// Invariants: the scanner is OpenCode's, unchanged (src/vendor/opencode); only the glue here is the plugin's.
import { Effect, Result } from "effect"
import { ShellParse } from "../vendor/opencode/shell/parse.js"
import { Wildcard } from "../vendor/opencode/util/wildcard.js"

/** One of OpenCode's permission rules (`Permission.Rule`): the agent's and the session's, as OpenCode stores them. */
export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/** A command as OpenCode's scanner reads it. */
export type ShellAnalysis =
  | {
      readonly kind: "parsed"
      /** Each subcommand, with the pattern "always allow" saves for it (`git status` saves `git status *`). */
      readonly commands: ReadonlyArray<{ readonly resource: string; readonly save: string }>
      /** Folders the command works in (`cd`, `pushd` and the like), absolute. */
      readonly directories: readonly string[]
    }
  | {
      /** The scanner cannot analyze it (`eval`, a heredoc, a dynamic command name...). */
      readonly kind: "opaque"
      readonly reason: string
    }

/**
 * The shell agy runs commands in, as OpenCode's scanner needs to know it: PowerShell on Windows (agy uses `pwsh`, or
 * Windows PowerShell when that is missing, per its CHANGELOG), else the person's login shell.
 */
export function agyShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "powershell"
  return env.SHELL?.trim() || "/bin/sh"
}

/** `command` read by OpenCode's scanner (`ShellParse.scan`), run in `cwd`. Any failure counts as opaque. */
export function analyzeCommand(command: string, cwd: string, shell: string = agyShell()): ShellAnalysis {
  try {
    const scanned = Effect.runSync(Effect.result(ShellParse.scan(command, shell, cwd)))
    if (Result.isFailure(scanned)) return { kind: "opaque", reason: scanned.failure.reason }
    return { kind: "parsed", commands: scanned.success.commands, directories: scanned.success.directories }
  } catch (err) {
    return { kind: "opaque", reason: err instanceof Error ? err.message : "scanner failed" }
  }
}

/**
 * OpenCode's `PermissionPolicy.hasDeny(fromRules(agent, session), "shell")` (`core/src/permission/policy.ts`): whether
 * any command can be denied by these rules. A rule for every resource (`*`) replaces what earlier rules made possible.
 * OpenCode refuses a command its scanner cannot analyze when this is true, because the deny rule cannot be matched
 * against subcommands it could not find.
 */
export function hasShellDeny(rules: readonly PermissionRule[]): boolean {
  const reachable = new Set<PermissionRule["effect"]>(["ask"])
  for (const rule of rules) {
    if (!Wildcard.match("shell", rule.action)) continue
    if (/^\*+(?: \*)?$/.test(rule.resource)) reachable.clear()
    reachable.add(rule.effect)
  }
  return reachable.has("deny")
}
