/**
 * Reads agy's own Tool Permission setting, read-only, so the plugin can say up front when agy may act without asking
 * OpenCode. ACP does not report this setting, so agy's settings file is the only source.
 *
 * The file is agy's internal format: every failure (missing file, unreadable, unexpected shape) returns undefined and
 * the caller says nothing, leaving the after-the-fact notice as the backstop. Never writes: changing the setting would
 * also change how agy behaves when used on its own.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** agy's default when `toolPermission` is absent (agy 1.5.25 logs `toolPermission=request` for such a file). */
const AGY_DEFAULT_TOOL_PERMISSION = "request"

/** Where agy 1.5.25 keeps its CLI settings: `agy acp` runs with `--gemini_dir=.gemini --app_data_dir=antigravity-cli`. */
export function agySettingsPath(home: string = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "settings.json")
}

/**
 * agy's Tool Permission value (`strict`, `request`, ...), the default when the key is absent, or undefined when it
 * cannot be known. Under a test runner the real file is never read unless a path is given.
 */
export function readAgyToolPermission(file?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (file === undefined && env.NODE_ENV === "test") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file ?? agySettingsPath(), "utf8"))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const value = (parsed as Record<string, unknown>).toolPermission
  if (value === undefined) return AGY_DEFAULT_TOOL_PERMISSION
  return typeof value === "string" && value.length > 0 ? value : undefined
}
