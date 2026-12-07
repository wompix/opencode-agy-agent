import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AcpProcess } from "../../src/acp/process.js"

test("a consumer that throws on one ACP message does not lose the messages after it", async () => {
  if (process.platform === "win32") return
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-throw-"))
  const bin = path.join(dir, "agy")
  const update = (kind: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s", update: { sessionUpdate: kind } },
    })
  const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "9.9.9" } } })
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nread line\nprintf '%s\\n%s\\n%s\\n' '${update("first")}' '${update("second")}' '${reply}'\nsleep 5\n`,
  )
  fs.chmodSync(bin, 0o755)
  const seen: string[] = []
  const proc = new AcpProcess({
    cwd: dir,
    binaryPath: bin,
    onUpdate: (_sid, u) => {
      seen.push(u.sessionUpdate)
      if (u.sessionUpdate === "first") throw new Error("consumer bug")
    },
  })
  try {
    const result = await proc.initialize()
    expect(result.agentInfo?.version).toBe("9.9.9")
    expect(seen).toEqual(["first", "second"])
  } finally {
    await proc.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a malformed line is logged by length only, never by its text", async () => {
  if (process.platform === "win32") return
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-malformed-"))
  const bin = path.join(dir, "agy")
  const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "9.9.9" } } })
  fs.writeFileSync(bin, `#!/bin/sh\nread line\nprintf '%s\\n%s\\n' '{secret file text' '${reply}'\nsleep 5\n`)
  fs.chmodSync(bin, 0o755)
  const logs: Array<{ message: string; meta?: Record<string, unknown> }> = []
  const proc = new AcpProcess({
    cwd: dir,
    binaryPath: bin,
    onLog: (_level, message, meta) => logs.push({ message, meta }),
  })
  try {
    await proc.initialize()
    const malformed = logs.find((log) => log.message === "Ignoring malformed ACP JSON line")
    expect(malformed?.meta).toEqual({ length: "{secret file text".length })
    expect(JSON.stringify(logs)).not.toContain("secret")
  } finally {
    await proc.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
