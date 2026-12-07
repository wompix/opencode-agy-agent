/**
 * A tiny display-only status file for other local OpenCode plugins (the usage sidebar and the info
 * hub). The host's plugin storage is namespaced per plugin, so a file is the only bridge.
 *
 * It carries the plan tier `agy` reported and whether requests are paused by an access block, and
 * nothing else: no credentials, no account identity, and no upstream error text. Quota itself is
 * not here, because `agy` does not report it over ACP; readers get that from `agy`'s own `/usage`
 * command. Writing is best effort and never throws into a turn.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export interface StatusSnapshot {
  readonly tier?: { readonly id?: string; readonly name: string }
  readonly blocked?: boolean
}

interface StatusFileBody {
  readonly v: 1
  readonly at: number
  readonly tier?: { readonly id?: string; readonly name: string }
  readonly blocked?: true
}

/** `OPENCODE_AGY_STATUS` overrides the path (tests and non-standard state homes). */
export function statusFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENCODE_AGY_STATUS
  if (override) return override
  const state = env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state")
  return path.join(state, "opencode", "antigravity.json")
}

/** The body a reader sees. Exported so a test can pin the exact shape. */
export function statusFileBody(status: StatusSnapshot, now: number): StatusFileBody {
  return {
    v: 1,
    at: now,
    ...(status.tier ? { tier: { ...(status.tier.id ? { id: status.tier.id } : {}), name: status.tier.name } } : {}),
    ...(status.blocked ? { blocked: true as const } : {}),
  }
}

let lastFile: string | undefined
let lastSignature: string | undefined

/**
 * Atomic write (a reader must never see half a file), skipped when nothing changed since this
 * process last wrote it. Under a test runner nothing is written unless a path was asked for
 * explicitly, so running the suite never touches the real state directory.
 *
 * Returns the path on a write; undefined when skipped or failed.
 */
export function writeStatusFile(
  status: StatusSnapshot,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env.NODE_ENV === "test" && !env.OPENCODE_AGY_STATUS) return undefined
  const file = statusFilePath(env)
  const body = statusFileBody(status, now)
  const signature = JSON.stringify({ tier: body.tier, blocked: body.blocked })
  if (file === lastFile && signature === lastSignature) return undefined
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, file)
    lastFile = file
    lastSignature = signature
    return file
  } catch {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // Nothing to clean up.
    }
    return undefined
  }
}

/** Drops the in-process comparison so the next write happens; used by tests. */
export function resetStatusFileCache(): void {
  lastFile = undefined
  lastSignature = undefined
}
