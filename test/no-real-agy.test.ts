import { describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { AcpProcess, resolveAgyBinary } from "../src/acp/process.js"
import { SessionBridgeManager } from "../src/bridge/registry.js"
import { fakeBridgeContext, readStreamParts } from "./helpers/bridge-context.js"
import { userText } from "./helpers/conversation.js"
import { NO_REAL_AGY } from "./setup.js"

const REASON = "must never launch the real agy"

describe("the test suite can never start the real agy (it would spend the contributor's quota)", () => {
  test("every lookup of agy finds the guard, not an installed agy", () => {
    expect(resolveAgyBinary()).toBe(NO_REAL_AGY)
  })

  test("starting agy without a fake fails with a message saying why", async () => {
    if (process.platform === "win32") return
    const proc = new AcpProcess({ cwd: import.meta.dir })
    try {
      const err = await proc.initialize().catch((e) => e)
      expect(String(err?.message)).toContain(REASON)
    } finally {
      await proc.dispose()
    }
  })

  test("a bridge given no fake process fails its turn with that message, not on someone's account", async () => {
    if (process.platform === "win32") return
    const cwd = os.tmpdir()
    const bridge = new SessionBridgeManager(fakeBridgeContext({ cwd }), cwd, { discoverModels: async () => [] })
    bridge.updateContextSnapshot("s", { systemText: "", agent: "build", tools: {} })
    try {
      const outcome = await bridge
        .createLanguageModel("gemini-4-neon")
        .doStream({ prompt: [userText("hi")], headers: { "x-opencode-session-id": "s" } } as any)
        .then(
          async ({ stream }) => JSON.stringify(await readStreamParts(stream)),
          (err) => String(err?.message),
        )
      expect(outcome).toContain(REASON)
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("a conversation whose folder is gone", () => {
  test("says the folder is gone, not that agy is missing", async () => {
    const proc = new AcpProcess({
      cwd: path.join(os.tmpdir(), "agy-folder-that-does-not-exist"),
      binaryPath: NO_REAL_AGY,
    })
    try {
      const err = await proc.initialize().catch((e) => e)
      expect(String(err?.message)).toContain("no longer exists")
      expect(String(err?.message)).not.toContain("not installed")
    } finally {
      await proc.dispose()
    }
  })
})
