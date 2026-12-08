// NOT a copy: the two functions of OpenCode's `core/src/shell/select.ts` (v2.4.5) that `parse.ts` uses, rewritten
// without the rest of that file (which needs OpenCode's internal services). Same results for any shell path; checked
// against the original by `test/vendor/opencode-shell.test.ts`. Everything else in this folder is OpenCode's own code,
// unchanged (see README.md here).
export * as ShellSelect from "./select.js"

import path from "node:path"

/** Shells OpenCode knows that are PowerShell (`select.ts` `META`, `ps: true`). */
const POWERSHELL = new Set(["powershell", "pwsh"])

/** OpenCode's `FSUtil.windowsPath` (`util/src/fs-util.ts`): MSYS, Cygwin and WSL drive paths as `C:/...`, on Windows. */
function windowsPath(p: string): string {
  if (process.platform !== "win32") return p
  return p
    .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
    .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
    .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
    .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
}

export function name(file: string) {
  // A Windows machine names its shell the Windows way (`C:\…\pwsh.exe`) whatever this server runs on.
  if (process.platform === "win32" || /^[A-Za-z]:[\\/]|\\|\.exe$/i.test(file))
    return path.win32.parse(windowsPath(file)).name.toLowerCase()
  return path.basename(file).toLowerCase()
}

export function ps(file: string) {
  return POWERSHELL.has(name(file))
}
