// Account-safety rules R1 to R5 and R8 (CONTRIBUTING.md; basis in docs/DECISIONS.md D1), pinned as a source scan plus behavior checks.
// If one of these fails, the change it caught is the kind that risks the user's Google account: fix the change,
// not the test.
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { buildAcpArgs, CLIENT_NAME } from "../src/acp/process.js"

const SRC = path.join(import.meta.dir, "..", "src")

/** Every source file with comments removed, so a comment may explain a rule without tripping it. */
const sources = fs
  .readdirSync(SRC, { recursive: true })
  .map(String)
  .filter((n) => n.endsWith(".ts"))
  .map((file) => ({
    file,
    code: fs
      .readFileSync(path.join(SRC, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((l) => !/^\s*\/\//.test(l))
      .join("\n"),
  }))

function offenders(pattern: RegExp, allow: readonly string[] = []): string[] {
  return sources.filter((s) => !allow.includes(s.file) && pattern.test(s.code)).map((s) => s.file)
}

describe("R1: agy owns its login; the plugin never touches OAuth credentials", () => {
  test.each([
    ["agy / gemini credential files", /oauth_creds|google_accounts|\.gemini\/|\.antigravity\/|credentials\.json/i],
    ["OAuth token fields", /refresh_token|access_token|id_token|\bbearer\s+ya29|ya29\./i],
    ["Google OAuth endpoints", /accounts\.google\.com|oauth2\.googleapis|\/o\/oauth2/i],
  ])("no source file reads %s", (_label, pattern) => {
    expect(offenders(pattern)).toEqual([])
  })
})

describe("R2: the only network traffic is the loopback relay; everything else is agy", () => {
  test("no Google endpoints are called directly", () => {
    expect(offenders(/googleapis\.com|cloudcode|generativelanguage|aiplatform\.googleapis/i)).toEqual([])
  })

  test("no outbound HTTP client is used", () => {
    expect(offenders(/\bfetch\(|node:https|from "https"|node:net\b|node:tls|axios|undici|node-fetch/)).toEqual([])
  })

  test("the only HTTP server is the relay, bound to 127.0.0.1", () => {
    expect(offenders(/node:http\b/, ["mcp-relay.ts"])).toEqual([])
    const relay = sources.find((s) => s.file === "mcp-relay.ts")?.code ?? ""
    expect(relay).toMatch(/listen\(0, "127\.0\.0\.1"/)
    expect(relay).not.toMatch(/listen\([^)]*"0\.0\.0\.0"|listen\([^)]*"::"/)
  })

  test("Authorization headers exist only for the relay's own per-process secret", () => {
    expect(offenders(/Authorization/i, ["mcp-relay.ts"])).toEqual([])
  })
})

describe("R3: an honest ACP client identity", () => {
  test("clientInfo is opencode-agy-agent and is not overridden anywhere", () => {
    expect(CLIENT_NAME).toBe("opencode-agy-agent")
    expect(offenders(/clientInfo:\s*\{\s*name:\s*(?!\s|CLIENT_NAME)/)).toEqual([])
  })
})

describe("R4: the stock agy, with documented flags only", () => {
  test("argv is exactly `acp --stdio --process-per-session`", () => {
    expect(buildAcpArgs()).toEqual(["acp", "--stdio", "--process-per-session"])
  })
})

describe("R9: nothing approves a permission request on its own", () => {
  test("the only allow decision is made after OpenCode's permission check", () => {
    // `allow_once` may be chosen only in bridge/permissions.ts, after ctx.permission.assert passed.
    expect(offenders(/allow_once/, ["bridge/permissions.ts"])).toEqual([])
  })

  test("a process without a permission handler refuses", async () => {
    const { AcpProcess } = await import("../src/acp/process.js")
    const refuse = (AcpProcess.prototype as any).refuseWithoutHandler
    const options = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ]
    expect(await refuse.call({}, { options })).toEqual({ outcome: "selected", optionId: "deny" })
    expect(await refuse.call({}, { options: [options[0]] })).toEqual({ outcome: "cancelled" })
  })
})

describe("R5: agy's own system instructions are never overridden", () => {
  test("no systemPrompt meta is ever sent", () => {
    expect(offenders(/systemPrompt/)).toEqual([])
  })
})

describe("R8: no automatic retry loop, and an access block never expires on a timer", () => {
  test("nothing schedules a retry or an unblock", () => {
    expect(offenders(/\bretry[-_]?after\b|setTimeout\([^)]*(clearAccessBlock|\bretry)|setInterval\(/i)).toEqual([])
  })
})
