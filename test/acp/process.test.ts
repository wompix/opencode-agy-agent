import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { discoverAcpModels } from "../../src/acp/catalog.js"
import {
  AcpProcess,
  AcpRpcError,
  AgyNotFoundError,
  agyVersionError,
  buildAcpArgs,
  CLIENT_NAME,
  CLIENT_VERSION,
  resolveAcpAuthMethod,
  resolveAgyBinary,
  versionAtLeast,
} from "../../src/acp/process.js"

function fakeAgyBinary(prefix: string, script: string, name = process.platform === "win32" ? "agy.exe" : "agy") {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const fakeBin = path.join(tmpDir, name)
  fs.writeFileSync(fakeBin, script)
  fs.chmodSync(fakeBin, 0o755)
  return { tmpDir, fakeBin, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) }
}

describe("resolveAgyBinary & missing binary handling", () => {
  test("respects AGY_BIN env override", () => {
    expect(resolveAgyBinary({ AGY_BIN: " /custom/path/agy " })).toBe("/custom/path/agy")
  })

  test("finds executable agy on PATH when present", () => {
    const { tmpDir, fakeBin, cleanup } = fakeAgyBinary("agy-bin-test-", "#!/bin/sh\nexit 0\n")
    try {
      expect(resolveAgyBinary({ PATH: tmpDir })).toBe(fakeBin)
    } finally {
      cleanup()
    }
  })

  test("discoverAcpModels throws AgyNotFoundError on missing binary", async () => {
    await expect(discoverAcpModels("/tmp", { binaryPath: "/nonexistent/path/agy-missing-bin" })).rejects.toBeInstanceOf(
      AgyNotFoundError,
    )
  })
})

describe("ACP client identity (compliance invariant)", () => {
  test("identifies honestly and does not impersonate a Google IDE client", async () => {
    // The name/version live in one constant to prevent drift from package.json.
    const pkg = await import("../../package.json")
    expect(CLIENT_NAME).toBe("opencode-agy-agent")
    expect(CLIENT_VERSION).toBe(pkg.default.version)

    // Must not claim to be an official Google/IDE ACP client.
    for (const spoof of ["zed", "jetbrains", "android-studio", "xcode", "antigravity-ide", "vscode"]) {
      expect(CLIENT_NAME.toLowerCase()).not.toContain(spoof)
    }
  })
})

describe("Spawn argv (quota-rate invariant)", () => {
  test("never passes --agent, so the default quota rate applies", () => {
    // Antigravity bills custom-agent conversations at a higher rate than the
    // default agent (Google confirmed the higher rate; users measured ~4x per
    // token). This provider only ever runs the default agent, so no argv the
    // plugin can produce may carry --agent, in either spelling.
    const args = buildAcpArgs()
    expect(args).not.toContain("--agent")
    expect(args.some((a) => a.startsWith("--agent="))).toBe(false)
  })

  test("builds exactly the documented ACP argv", () => {
    expect(buildAcpArgs()).toEqual(["acp", "--stdio", "--process-per-session"])
  })
})

describe("agy version gate", () => {
  test("accepts versions at or above the minimum", () => {
    expect(agyVersionError("1.5.25")).toBeUndefined()
    expect(agyVersionError("1.5.26")).toBeUndefined()
    expect(agyVersionError("1.6.0")).toBeUndefined()
    expect(agyVersionError("2.0.0")).toBeUndefined()
  })

  test("rejects older versions with an actionable message", () => {
    for (const old of ["1.5.24", "1.5.17", "1.5.9", "1.4.99", "0.9.0"]) {
      const err = agyVersionError(old)
      expect(err).toBeInstanceOf(Error)
      expect(err!.message).toContain("agy update")
      expect(err!.message).toContain(old)
    }
  })

  test("rejects an unreported version rather than assuming compatibility", () => {
    // Same stance as Claude Agent: an unknown version means the check could not
    // run, which is a failure, not a pass.
    const err = agyVersionError(undefined)
    expect(err).toBeInstanceOf(Error)
    expect(err!.message).toContain("agy update")
  })

  test("ignores pre-release and build suffixes", () => {
    expect(versionAtLeast("1.5.17-beta.3", "1.5.17")).toBe(true)
    expect(versionAtLeast("1.5.17+abc123", "1.5.17")).toBe(true)
    expect(versionAtLeast("1.5.16-beta", "1.5.17")).toBe(false)
  })

  test("compares numerically, not lexically", () => {
    // The bug a string compare would introduce: "1.5.9" > "1.5.17" lexically.
    expect(versionAtLeast("1.5.9", "1.5.17")).toBe(false)
    expect(versionAtLeast("1.10.0", "1.5.17")).toBe(true)
  })
})

describe("account-safety invariants for the agy command line", () => {
  const FORBIDDEN = [
    "--agent",
    "--override_user_agent_name",
    "--override-user-agent-name",
    "--cloud_code_endpoint",
    "--cloud-code-endpoint",
    "--use_stubby_auth",
    "--app-data-dir",
    "--app_data_dir",
    "--gemini-dir",
    "--gemini_dir",
    "--is_google3_workspace",
    "--is_google_internal",
    "--worker",
    "--dangerously-skip-permissions",
  ]
  const ALLOWED = new Set(["acp", "--stdio", "--process-per-session"])

  test("argv only ever contains allow-listed flags", () => {
    for (const a of buildAcpArgs()) {
      expect(ALLOWED.has(a)).toBe(true)
      expect(FORBIDDEN.some((f) => a === f || a.startsWith(`${f}=`))).toBe(false)
    }
  })

  test("no source file spells a forbidden identity/endpoint flag, and permissions are never auto-skipped", () => {
    const dir = path.join(import.meta.dir, "..", "..", "src")
    for (const f of fs
      .readdirSync(dir, { recursive: true })
      .map(String)
      .filter((n) => n.endsWith(".ts"))) {
      const text = fs.readFileSync(path.join(dir, f), "utf8")
      for (const flag of FORBIDDEN.filter((x) => x !== "--agent")) {
        // Comments may explain why a flag is banned; code may not pass it.
        const code = text
          .split("\n")
          .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
          .join("\n")
        expect(code.includes(`"${flag}"`)).toBe(false)
      }
    }
  })
})

describe("untrusted agy output", () => {
  test("a JSON line that is not an object (`null`, a number) is ignored instead of throwing", async () => {
    if (process.platform === "win32") return
    // Prints `null` and `42` before answering `initialize` (request id 1), then idles until it is disposed.
    const { tmpDir, fakeBin, cleanup } = fakeAgyBinary(
      "agy-null-line-",
      '#!/bin/sh\nread line\necho null\necho 42\necho \'{"jsonrpc":"2.0","id":1,"result":{"agentInfo":{"version":"9.9.9"}}}\'\nsleep 5\n',
      "agy",
    )
    const proc = new AcpProcess({ cwd: tmpDir, binaryPath: fakeBin })
    try {
      await proc.initialize()
      expect(proc.agentVersion).toBe("9.9.9")
    } finally {
      await proc.dispose()
      cleanup()
    }
  })
})

describe("reading agy's stdout", () => {
  test("a message split across writes, and several messages in one write, all arrive in order", async () => {
    if (process.platform === "win32") return
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stdout-"))
    const fakeBin = path.join(tmpDir, "agy")
    const update = (n: number) =>
      `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","n":${n}}}}`
    // Two updates and half of the `initialize` answer in one write; the rest of the answer and a third update later.
    fs.writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        "read line",
        `printf '%s\\n%s\\n{"jsonrpc":"2.0","id":1,"res' '${update(1)}' '${update(2)}'`,
        "sleep 0.2",
        `printf 'ult":{"agentInfo":{"version":"9.9.9"}}}\\n%s\\n' '${update(3)}'`,
        "sleep 5",
        "",
      ].join("\n"),
    )
    fs.chmodSync(fakeBin, 0o755)
    const seen: unknown[] = []
    const proc = new AcpProcess({
      cwd: tmpDir,
      binaryPath: fakeBin,
      onUpdate: (_sid, u) => seen.push((u as unknown as { n: number }).n),
    })
    try {
      await proc.initialize()
      expect(proc.agentVersion).toBe("9.9.9")
      for (let i = 0; i < 50 && seen.length < 3; i++) await new Promise((r) => setTimeout(r, 10))
      expect(seen).toEqual([1, 2, 3])
    } finally {
      await proc.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("an unfinished line past 16 MB fails pending requests and stops the process", async () => {
    if (process.platform === "win32") return
    const { tmpDir, fakeBin, cleanup } = fakeAgyBinary(
      "agy-overflow-",
      "#!/bin/sh\nread line\nhead -c 17000000 /dev/zero | tr '\\0' x\nsleep 5\n",
      "agy",
    )
    const proc = new AcpProcess({ cwd: tmpDir, binaryPath: fakeBin })
    try {
      const err = await proc.initialize().catch((e) => e)
      expect(String(err?.message)).toContain("ACP stdout buffer overflow")
      expect(proc.isClosed).toBe(true)
    } finally {
      await proc.dispose()
      cleanup()
    }
    // A cap, not a wait (D21): the test ends as soon as the process is stopped. Pushing 17 MB through a shell pipe
    // takes longer than the default 5 s on a heavily loaded machine.
  }, 30_000)
})

describe("agy's stderr in exit messages", () => {
  test("keeps a line split across chunks whole, cuts long lines, and keeps an unfinished last line", async () => {
    if (process.platform === "win32") return
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stderr-"))
    const fakeBin = path.join(tmpDir, "agy")
    // One line written in two parts with a pause between, a 5000-character line, then a last line with no newline.
    fs.writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        "printf 'first ha' >&2",
        "sleep 0.2",
        "printf 'lf\\n' >&2",
        "head -c 5000 /dev/zero | tr '\\0' x >&2",
        "printf '\\n' >&2",
        "printf 'no newline at the end' >&2",
        // Node can report the exit before the last stderr bytes are read; the pause keeps the test deterministic.
        "sleep 0.2",
        "exit 3",
        "",
      ].join("\n"),
    )
    fs.chmodSync(fakeBin, 0o755)
    let tail = ""
    const exited = new Promise<void>((resolve) => {
      new AcpProcess({
        cwd: tmpDir,
        binaryPath: fakeBin,
        onExit: (_code, _signal, stderrTail) => {
          tail = stderrTail
          resolve()
        },
      })
    })
    try {
      await exited
      const lines = tail.split("\n")
      expect(lines[0]).toBe("first half")
      expect(lines[1]).toBe(`${"x".repeat(2000)}... (line truncated)`)
      expect(lines[2]).toBe("no newline at the end")
      expect(lines).toHaveLength(3)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe("agy's advertised prompt capabilities", () => {
  test.each([
    ['{"image":true}', true],
    ['{"image":false}', false],
    ["{}", false],
  ])("promptCapabilities %s -> accepts images: %s", async (caps, expected) => {
    if (process.platform === "win32") return
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-caps-"))
    const fakeBin = path.join(tmpDir, "agy")
    const result = `{"jsonrpc":"2.0","id":1,"result":{"agentInfo":{"version":"9.9.9"},"agentCapabilities":{"promptCapabilities":${caps}}}}`
    fs.writeFileSync(fakeBin, `#!/bin/sh\nread line\necho '${result}'\nsleep 5\n`)
    fs.chmodSync(fakeBin, 0o755)
    const proc = new AcpProcess({ cwd: tmpDir, binaryPath: fakeBin })
    try {
      await proc.initialize()
      expect(proc.acceptsImages).toBe(expected)
    } finally {
      await proc.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe("agy's JSON-RPC errors keep their code", () => {
  test("an error response rejects with an AcpRpcError carrying the code", async () => {
    if (process.platform === "win32") return
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rpc-error-"))
    const fakeBin = path.join(tmpDir, "agy")
    const reply = '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"Please log in first"}}'
    fs.writeFileSync(fakeBin, `#!/bin/sh\nread line\necho '${reply}'\nsleep 5\n`)
    fs.chmodSync(fakeBin, 0o755)
    const proc = new AcpProcess({ cwd: tmpDir, binaryPath: fakeBin })
    try {
      const err = await proc.initialize().catch((e) => e)
      expect(err).toBeInstanceOf(AcpRpcError)
      expect(err.code).toBe(-32000)
      expect(err.message).toBe("Please log in first (ACP code -32000)")
    } finally {
      await proc.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe("readings that used to go wrong", () => {
  test("a version with a `v` prefix or a build note is read as its number", () => {
    expect(versionAtLeast("v1.6.0", "1.5.17")).toBe(true)
    expect(versionAtLeast("1.6.0 (build 7)", "1.5.17")).toBe(true)
    expect(versionAtLeast("1.5.16", "1.5.17")).toBe(false)
    expect(versionAtLeast("unknown", "1.5.17")).toBe(false)
  })

  test("the sign-in method is read whatever its case", () => {
    expect(resolveAcpAuthMethod({ OPENCODE_AGY_AUTH_METHOD: "OAuth-Personal", GEMINI_API_KEY: "k" })).toBe(
      "oauth-personal",
    )
  })
})
