import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { agySettingsPath, readAgyToolPermission } from "../../src/acp/agy-settings.js"

const roots: string[] = []

/** A settings file with the given raw content, in its own temp directory. */
function settingsFile(content?: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-settings-"))
  roots.push(root)
  const file = path.join(root, "settings.json")
  if (content !== undefined) fs.writeFileSync(file, content)
  return file
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe("agy Tool Permission (read-only)", () => {
  test("reads the value agy saved", () => {
    expect(readAgyToolPermission(settingsFile('{"toolPermission":"strict","verbosity":"high"}'))).toBe("strict")
    expect(readAgyToolPermission(settingsFile('{"toolPermission":"request"}'))).toBe("request")
  })

  test("a settings file without the key means agy's default, request", () => {
    expect(readAgyToolPermission(settingsFile('{"showThinking":true}'))).toBe("request")
  })

  test("anything that cannot be read or understood is unknown, never a guess", () => {
    expect(readAgyToolPermission(settingsFile())).toBeUndefined() // missing file
    expect(readAgyToolPermission(settingsFile("{not json"))).toBeUndefined()
    expect(readAgyToolPermission(settingsFile("[]"))).toBeUndefined()
    expect(readAgyToolPermission(settingsFile("null"))).toBeUndefined()
    expect(readAgyToolPermission(settingsFile('{"toolPermission":true}'))).toBeUndefined()
    expect(readAgyToolPermission(settingsFile('{"toolPermission":""}'))).toBeUndefined()
  })

  test("never changes the file", () => {
    const content = '{"toolPermission":"request"}'
    const file = settingsFile(content)
    readAgyToolPermission(file)
    expect(fs.readFileSync(file, "utf8")).toBe(content)
  })

  test("under the test runner the real settings file is never read", () => {
    expect(readAgyToolPermission(undefined, { NODE_ENV: "test" })).toBeUndefined()
  })

  test("the path is agy's CLI settings file under the home directory", () => {
    expect(agySettingsPath("/home/u")).toBe(path.join("/home/u", ".gemini", "antigravity-cli", "settings.json"))
  })
})
