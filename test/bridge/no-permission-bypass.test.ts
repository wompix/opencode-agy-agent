import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

describe("no code path can bypass OpenCode's permission system (source scan)", () => {
  const SRC = path.join(import.meta.dir, "..", "..", "src")
  const code = fs
    .readdirSync(SRC, { recursive: true })
    .map(String)
    .filter((n) => n.endsWith(".ts"))
    .map((n) => ({
      file: n,
      text: fs
        .readFileSync(path.join(SRC, n), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .filter((l) => !/^\s*\/\//.test(l))
        .join("\n"),
    }))

  test.each([
    ["auto mode", /["']auto["']/],
    ["accept-edits mode", /accept-edits/],
    ["an allow_always selection", /allow_always/],
    ["skipping permissions", /dangerously|skipPermissions/i],
    ["a direct agy mode setter", /\.setMode\(/],
  ])("src/ never mentions %s", (_label, pattern) => {
    for (const { file, text } of code) {
      expect(`${file}: ${pattern.test(text)}`).toBe(`${file}: false`)
    }
  })
})
