import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

const SRC = path.join(import.meta.dir, "..", "src")

/** Every relative module a file pulls in, as a path under src/ without extension. */
function relativeImports(file: string): string[] {
  const text = fs.readFileSync(path.join(SRC, file), "utf8")
  const specs = [...text.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]*)"/g)].map((m) => m[1])
  return specs.map((s) => path.posix.normalize(path.posix.join(path.posix.dirname(file), s)).replace(/\.js$/, ""))
}

function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(path.join(SRC, dir), { recursive: true })
    .map(String)
    .filter((n) => n.endsWith(".ts"))
    .map((n) => path.posix.join(dir, n))
}

describe("import direction (one module, one reason to change)", () => {
  test("acp/ imports nothing from bridge/ or prompt/", () => {
    for (const file of filesUnder("acp")) {
      for (const dep of relativeImports(file)) {
        expect(`${file} -> ${dep}`).not.toMatch(/-> (bridge|prompt)\//)
      }
    }
  })

  test("prompt/ imports nothing from bridge/", () => {
    for (const file of filesUnder("prompt")) {
      for (const dep of relativeImports(file)) {
        expect(`${file} -> ${dep}`).not.toMatch(/-> bridge\//)
      }
    }
  })

  test("bridge/ never imports the plugin entry point", () => {
    for (const file of filesUnder("bridge")) {
      for (const dep of relativeImports(file)) {
        expect(`${file} -> ${dep}`).not.toMatch(/-> index$/)
      }
    }
  })

  test("index.ts reaches acp/ and prompt/ only through bridge/", () => {
    for (const dep of relativeImports("index.ts")) {
      expect(`index.ts -> ${dep}`).not.toMatch(/-> (acp|prompt)\//)
    }
  })
})
