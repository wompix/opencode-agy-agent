import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AcpProcess } from "../../src/acp/process.js"

/** A fake agy that ignores its input and runs until it is killed. */
function longRunningAgy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stop-"))
  const bin = path.join(dir, "agy")
  fs.writeFileSync(bin, "#!/bin/sh\nexec sleep 30\n")
  fs.chmodSync(bin, 0o755)
  return { dir, bin, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("stopping agy really stops it", () => {
  test("after a pipe error marked it closed, dispose() still kills the process", async () => {
    if (process.platform === "win32") return
    const fake = longRunningAgy()
    const proc = new AcpProcess({ cwd: fake.dir, binaryPath: fake.bin })
    const child = (proc as any).child
    try {
      await new Promise((resolve) => setTimeout(resolve, 50))
      child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
      expect(proc.isClosed).toBe(true)
      await proc.dispose()
      expect(alive(child.pid)).toBe(false)
    } finally {
      if (alive(child.pid)) process.kill(child.pid, "SIGKILL")
      fake.cleanup()
    }
  })

  test("dispose() during a killImmediate() waits for the same exit", async () => {
    if (process.platform === "win32") return
    const fake = longRunningAgy()
    const proc = new AcpProcess({ cwd: fake.dir, binaryPath: fake.bin })
    const child = (proc as any).child
    try {
      await new Promise((resolve) => setTimeout(resolve, 50))
      proc.killImmediate()
      await proc.dispose()
      expect(alive(child.pid)).toBe(false)
    } finally {
      if (alive(child.pid)) process.kill(child.pid, "SIGKILL")
      fake.cleanup()
    }
  })
})
