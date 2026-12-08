import { describe, expect, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { ShellSelect } from "../../src/vendor/opencode/shell/select.js"

const ROOT = path.join(import.meta.dir, "..", "..")
const VENDOR = path.join(ROOT, "src", "vendor", "opencode")
/** The OpenCode checkout `bun run refs` makes; absent in CI. */
const UPSTREAM = path.join(ROOT, "references", "opencode", "packages", "core", "src")

/**
 * OpenCode v2.4.5's files, byte for byte. A change to a file here fails this test: the copies are never edited, only
 * replaced from a new OpenCode version (src/vendor/opencode/README.md), with these hashes updated in the same change.
 */
const PINNED: Readonly<Record<string, string>> = {
  "shell/scan.ts": "d66e01ef43ddd1147f62cf13b273c4d08ad77a56c4cd6d6da894b069611e8d3a",
  "shell/parse.ts": "d34114f6c9767a1d98d484d5746e5a1474eaf0522b7a2af9c2aac274508f8f9e",
  "util/wildcard.ts": "6360c790f52d025a061ebf0cdca5c4bc380b1b1f07cbab768998e36ca5171ad7",
}

const sha256 = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")

describe("OpenCode's shell scanner, vendored unchanged (D22)", () => {
  test.each(Object.keys(PINNED))("%s is OpenCode's file, unedited", (file) => {
    expect(sha256(path.join(VENDOR, file))).toBe(PINNED[file])
  })

  test.each(Object.keys(PINNED))("%s matches the OpenCode checkout, when there is one", (file) => {
    const upstream = path.join(UPSTREAM, file)
    if (!fs.existsSync(upstream)) return
    // A mismatch means the supported OpenCode version moved: copy the file again and update its hash above.
    expect(sha256(upstream)).toBe(PINNED[file])
  })

  test("OpenCode's license travels with the copies", () => {
    expect(fs.readFileSync(path.join(VENDOR, "LICENSE"), "utf8")).toContain("MIT License")
  })
})

describe("select.ts: the two functions parse.ts needs, as OpenCode's select.ts answers them", () => {
  test.each([
    ["/bin/zsh", "zsh", false],
    ["/usr/local/bin/bash", "bash", false],
    ["/bin/sh", "sh", false],
    ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "pwsh", true],
    ["powershell", "powershell", true],
    ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell", true],
    ["/usr/bin/fish", "fish", false],
  ] as const)("%s is named %s, PowerShell: %p", (file, name, ps) => {
    expect(ShellSelect.name(file)).toBe(name)
    expect(ShellSelect.ps(file)).toBe(ps)
  })

  test("OpenCode's select.ts still marks exactly pwsh and powershell as PowerShell, when there is a checkout", () => {
    const upstream = path.join(UPSTREAM, "shell", "select.ts")
    if (!fs.existsSync(upstream)) return
    const marked = [...fs.readFileSync(upstream, "utf8").matchAll(/^\s+(\w+): \{[^}]*ps: true[^}]*\}/gm)].map(
      (m) => m[1],
    )
    expect(marked.sort()).toEqual(["powershell", "pwsh"])
  })
})
