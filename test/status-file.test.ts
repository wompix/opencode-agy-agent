import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resetStatusFileCache, statusFileBody, statusFilePath, writeStatusFile } from "../src/status-file.js"

const roots: string[] = []

function tempFile(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-status-"))
  roots.push(root)
  return path.join(root, "nested", "antigravity.json")
}

afterEach(() => {
  resetStatusFileCache()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe("status file", () => {
  test("the body carries the tier and the block flag, never a reason or identity", () => {
    expect(statusFileBody({ tier: { id: "g1-pro", name: "Google AI Pro" }, blocked: true }, 5)).toEqual({
      v: 1,
      at: 5,
      tier: { id: "g1-pro", name: "Google AI Pro" },
      blocked: true,
    })
    expect(statusFileBody({ tier: { name: "Google AI Pro" } }, 5)).toEqual({
      v: 1,
      at: 5,
      tier: { name: "Google AI Pro" },
    })
    expect(statusFileBody({ blocked: false }, 5)).toEqual({ v: 1, at: 5 })
  })

  test("the path honours its override, then the XDG state home", () => {
    expect(statusFilePath({ OPENCODE_AGY_STATUS: "/tmp/x.json" } as NodeJS.ProcessEnv)).toBe("/tmp/x.json")
    expect(statusFilePath({ XDG_STATE_HOME: "/tmp/state" } as NodeJS.ProcessEnv)).toBe(
      path.join("/tmp/state", "opencode", "antigravity.json"),
    )
  })

  test("a write is atomic, private and readable, and an unchanged status is skipped", () => {
    const file = tempFile()
    const env = { OPENCODE_AGY_STATUS: file } as NodeJS.ProcessEnv
    expect(writeStatusFile({ tier: { name: "Google AI Pro" } }, 1, env)).toBe(file)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ v: 1, at: 1, tier: { name: "Google AI Pro" } })
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(path.dirname(file))).toEqual(["antigravity.json"])

    expect(writeStatusFile({ tier: { name: "Google AI Pro" } }, 2, env)).toBeUndefined()
    expect(writeStatusFile({ tier: { name: "Google AI Pro" }, blocked: true }, 3, env)).toBe(file)
    expect(JSON.parse(fs.readFileSync(file, "utf8")).blocked).toBe(true)
  })

  test("nothing is written under a test runner unless a path was asked for", () => {
    const env = { NODE_ENV: "test", XDG_STATE_HOME: path.join(os.tmpdir(), "agy-never-written") } as NodeJS.ProcessEnv
    expect(writeStatusFile({ tier: { name: "Google AI Pro" } }, 1, env)).toBeUndefined()
    expect(fs.existsSync(path.join(os.tmpdir(), "agy-never-written"))).toBe(false)
  })

  test("a path that cannot be written fails quietly", () => {
    const file = tempFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // A directory where the file should go: the rename fails, and nothing is thrown or left behind.
    fs.mkdirSync(file)
    const env = { OPENCODE_AGY_STATUS: file } as NodeJS.ProcessEnv
    expect(writeStatusFile({ tier: { name: "Google AI Pro" } }, 1, env)).toBeUndefined()
    expect(fs.readdirSync(path.dirname(file))).toEqual(["antigravity.json"])
  })
})
