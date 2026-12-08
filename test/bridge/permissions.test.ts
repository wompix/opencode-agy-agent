import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { decidePermission, type PermissionAssertInput } from "../../src/bridge/permissions.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"

const OPTS = {
  always: { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
  once: { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  reject: { optionId: "reject_once", kind: "reject_once", name: "Reject" },
  agyAllow: { optionId: "allow", kind: "allow_once", name: "Allow" },
  agyDeny: { optionId: "deny", kind: "reject_once", name: "Deny" },
}
type Decision = Awaited<ReturnType<typeof decidePermission>>
const LS = { kind: "execute", name: "run_command", title: "ls", rawInput: { CommandLine: "ls" } }

/** OpenCode's rules, as `decidePermission` sees them: every question it asks is recorded, and `assert` may deny. */
function harness(assert: (input: PermissionAssertInput) => Promise<void> = async () => {}) {
  const calls: PermissionAssertInput[] = []
  const deps = {
    assert: async (input: PermissionAssertInput) => {
      calls.push(input)
      await assert(input)
    },
  }
  const ask = (params: any, agent: string | null = "build") =>
    decidePermission(
      deps,
      { sessionID: "perm1", agent: agent ?? undefined, cwd: "/tmp/acp-test-dir", relayTools: new Set(["execute"]) },
      params,
    )
  return { calls, ask }
}

const denying = async () => {
  throw new Error("denied")
}

describe("permission requests grant one-time decisions only", () => {
  test.each<{ name: string; options: object[]; toolCall: object; expected: Decision }>([
    {
      name: "prefers allow_once over allow_always regardless of order",
      options: [OPTS.always, OPTS.reject, OPTS.once],
      toolCall: LS,
      expected: { outcome: "selected", optionId: "allow_once" },
    },
    {
      name: "never selects allow_always when it is the only allow option",
      options: [OPTS.reject, OPTS.always],
      toolCall: LS,
      expected: { outcome: "cancelled" },
    },
    {
      name: "never falls back to a reject option as if it were an allow",
      options: [OPTS.reject],
      toolCall: LS,
      expected: { outcome: "cancelled" },
    },
    {
      name: "an option id that merely contains 'allow' is not an allow without the allow_once kind",
      options: [{ optionId: "allow-forever", name: "Allow forever" }, OPTS.reject],
      toolCall: { kind: "execute", name: "x", title: "ls", rawInput: { CommandLine: "ls" } },
      expected: { outcome: "cancelled" },
    },
    {
      name: "real agy option ids (allow / deny) are matched by kind",
      options: [OPTS.agyAllow, OPTS.agyDeny],
      toolCall: { kind: "edit", name: "edit_file", title: "File", locations: [{ path: "/private/tmp/w/hello.txt" }] },
      expected: { outcome: "selected", optionId: "allow" },
    },
  ])("$name", async ({ options, toolCall, expected }) => {
    expect(await harness().ask({ options, toolCall })).toEqual(expected)
  })

  test.each(["execute", "edit", "read", "fetch", "delete", "other"])(
    "allow_always is not chosen for a %s tool, whatever the rules say",
    async (kind) => {
      const out = await harness().ask({
        options: [OPTS.always, OPTS.once, OPTS.reject],
        toolCall: { kind, name: "t", title: "t", locations: [{ path: "/tmp/x" }], rawInput: { CommandLine: "ls" } },
      })
      expect(out).toEqual({ outcome: "selected", optionId: "allow_once" })
    },
  )
})

describe("a request OpenCode's rules deny", () => {
  const rm = { kind: "execute", name: "x", title: "rm -rf /", rawInput: { CommandLine: "rm -rf /" } }

  test("selects the reject option", async () => {
    const out = await harness(denying).ask({ options: [OPTS.once, OPTS.reject], toolCall: rm })
    expect(out).toEqual({ outcome: "selected", optionId: "reject_once" })
  })

  test("is cancelled when there is no reject option to select", async () => {
    const out = await harness(denying).ask({ options: [OPTS.once], toolCall: rm })
    expect(out).toEqual({ outcome: "cancelled" })
  })
})

describe("what OpenCode's rules are asked", () => {
  test("a file edit with a target path is asked with the real agent, its resources and a save list", async () => {
    const { ask, calls } = harness()
    const out = await ask(
      {
        options: [OPTS.always, OPTS.once, OPTS.reject],
        toolCall: { kind: "edit", name: "write_file", title: "edit", locations: [{ path: "/tmp/acp-test-dir/a.ts" }] },
      },
      "plan",
    )
    expect(out).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(calls).toMatchObject([
      { sessionID: "perm1", agent: "plan", action: "edit", resources: ["a.ts"], save: ["*"] },
    ])
  })

  test("an edit whose own input names another file is asked for that file too, as OpenCode asks for what it writes", async () => {
    const { ask, calls } = harness()
    await ask({
      options: [OPTS.once, OPTS.reject],
      toolCall: {
        kind: "edit",
        name: "write_to_file",
        title: "edit",
        locations: [{ path: "/tmp/acp-test-dir/a.ts" }],
        rawInput: { TargetFile: "/etc/hosts", CodeContent: "x" },
      },
    })
    expect(calls).toMatchObject([
      { action: "external_directory", resources: ["/etc/*"] },
      { action: "edit", resources: ["a.ts", "/etc/hosts"], save: ["a.ts", "/etc/hosts"] },
    ])
  })

  test("an edit naming the same file as its location is asked once", async () => {
    const { ask, calls } = harness()
    await ask({
      options: [OPTS.once, OPTS.reject],
      toolCall: {
        kind: "edit",
        name: "replace_file_content",
        title: "edit",
        locations: [{ path: "/tmp/acp-test-dir/a.ts" }],
        rawInput: { TargetFile: "a.ts", TargetContent: "a", ReplacementContent: "b" },
      },
    })
    expect(calls).toMatchObject([{ action: "edit", resources: ["a.ts"], save: ["*"] }])
  })

  test("an edit is refused when the file its own input names is denied", async () => {
    const { ask } = harness(async (input) => {
      if (input.resources.includes("/etc/hosts")) throw new Error("denied")
    })
    const out = await ask({
      options: [OPTS.once, OPTS.reject],
      toolCall: {
        kind: "edit",
        name: "write_to_file",
        title: "edit",
        locations: [{ path: "/tmp/acp-test-dir/a.ts" }],
        rawInput: { TargetFile: "/etc/hosts", CodeContent: "x" },
      },
    })
    expect(out).toEqual({ outcome: "selected", optionId: "reject_once" })
  })

  test("a command is asked as `shell` with its text, and saves OpenCode's own pattern for it", async () => {
    const { ask, calls } = harness()
    await ask({
      options: [OPTS.once, OPTS.reject],
      toolCall: { kind: "execute", name: "run_command", title: "ls -la", rawInput: { CommandLine: "ls -la" } },
    })
    expect(calls).toMatchObject([{ action: "shell", resources: ["ls -la"], save: ["ls *"] }])
  })
})

describe("requests decided without asking OpenCode's rules", () => {
  test.each<{ name: string; agent?: string | null; toolCall: object; expected: Decision }>([
    {
      name: "a file edit without a target path is denied",
      toolCall: { kind: "edit", name: "write_file", title: "edit something" },
      expected: { outcome: "selected", optionId: "reject_once" },
    },
    {
      name: "a file delete without a target path is denied",
      toolCall: { kind: "delete", name: "write_file", title: "edit something" },
      expected: { outcome: "selected", optionId: "reject_once" },
    },
    {
      name: "a file move without a target path is denied",
      toolCall: { kind: "move", name: "write_file", title: "edit something" },
      expected: { outcome: "selected", optionId: "reject_once" },
    },
    {
      name: "a request with no known agent is refused",
      agent: null,
      toolCall: { kind: "execute", name: "x", title: "ls", rawInput: { CommandLine: "ls" } },
      expected: { outcome: "selected", optionId: "reject_once" },
    },
    {
      name: "our own Code Mode relay tools are allowed once, since OpenCode enforces rules when they run",
      toolCall: { name: "mcp_oc_execute", title: "execute" },
      expected: { outcome: "selected", optionId: "allow_once" },
    },
  ])("$name", async ({ agent, toolCall, expected }) => {
    const { ask, calls } = harness()
    expect(await ask({ options: [OPTS.once, OPTS.reject], toolCall }, agent)).toEqual(expected)
    expect(calls).toEqual([])
  })
})

describe("an `mcp_oc_` name the relay does not serve is asked like any other agy tool", () => {
  test.each([
    { name: "a tool of the person's own `oc` server in agy", tool: "mcp_oc_delete_everything" },
    { name: "a tool of a server named `oc_<something>`", tool: "mcp_oc_files_write" },
  ])("$name", async ({ tool }) => {
    const { ask, calls } = harness(denying)
    const out = await ask({ options: [OPTS.once, OPTS.reject], toolCall: { kind: "other", name: tool, title: tool } })
    expect(out).toEqual({ outcome: "selected", optionId: "reject_once" })
    expect(calls).toMatchObject([{ action: "antigravity.other", resources: [tool] }])
  })

  test("without the session's tool list, not even a real relay tool is taken on trust", async () => {
    const { calls } = harness()
    const deps = { assert: async (input: PermissionAssertInput) => void calls.push(input) }
    await decidePermission(
      deps,
      { sessionID: "perm1", agent: "build", cwd: "/tmp/acp-test-dir" },
      { options: [OPTS.once, OPTS.reject], toolCall: { kind: "other", name: "mcp_oc_execute", title: "execute" } },
    )
    expect(calls).toMatchObject([{ action: "antigravity.other" }])
  })
})

describe("the session registry decides permissions with the turn's agent", () => {
  const bridgeWithAgent = (agent: string | undefined, tools: Record<string, unknown> = {}) => {
    const seen: any[] = []
    const ctx = fakeBridgeContext()
    ctx.permission = {
      assert: (input: any) => {
        seen.push(input)
        return Effect.void
      },
    }
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir")
    if (agent) bridge.updateContextSnapshot("perm-reg", { systemText: "", agent, tools: tools as any })
    const s = (bridge as any).getOrCreateSession("perm-reg")
    return { seen, ask: (params: any) => (bridge as any).handlePermissionRequest(s, params) }
  }
  const request = {
    options: [OPTS.once, OPTS.reject],
    toolCall: { kind: "edit", name: "e", title: "e", locations: [{ path: "/tmp/acp-test-dir/a.ts" }] },
  }

  test("passes the agent captured from OpenCode, not a hard-coded one", async () => {
    const { seen, ask } = bridgeWithAgent("explore")
    expect(await ask(request)).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(seen).toMatchObject([{ sessionID: "perm-reg", agent: "explore", action: "edit", save: ["*"] }])
  })

  test("picks the one-time allow from agy's real allow / deny options", async () => {
    const { ask } = bridgeWithAgent("build")
    const out = await ask({
      options: [OPTS.agyAllow, OPTS.agyDeny],
      toolCall: {
        kind: "edit",
        name: "edit_file",
        title: "File hello.txt",
        locations: [{ path: "/private/tmp/w/hello.txt" }],
        rawInput: { Path: "/tmp/w/hello.txt", Target: "a", Replacement: "b" },
      },
    })
    expect(out).toEqual({ outcome: "selected", optionId: "allow" })
  })

  test("a tool the relay serves this session is allowed once without asking; one it does not is asked", async () => {
    const { seen, ask } = bridgeWithAgent("build", { execute: { description: "Run JS", input: { type: "object" } } })
    const relayed = (name: string) => ({
      options: [OPTS.once, OPTS.reject],
      toolCall: { kind: "other", name, title: name },
    })
    expect(await ask(relayed("mcp_oc_execute"))).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(seen).toEqual([])
    await ask(relayed("mcp_oc_other_tool"))
    expect(seen).toMatchObject([{ action: "antigravity.other" }])
  })

  describe("a command OpenCode's scanner cannot analyze, judged by the agent's and the session's rules", () => {
    const unanalyzable = {
      options: [OPTS.once, OPTS.reject],
      toolCall: { kind: "execute", name: "run_command", title: "x", rawInput: { CommandLine: 'rm -rf "~' } },
    }
    const bridgeWithRules = (agentRules: () => unknown, sessionRules: unknown[] = []) => {
      const ctx = fakeBridgeContext({
        agentRules,
        sessionInfo: () => ({ location: { directory: "/tmp/acp-test-dir" }, permissions: sessionRules }),
      })
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir")
      bridge.updateContextSnapshot("perm-shell", { systemText: "", agent: "build", tools: {} })
      const s = (bridge as any).getOrCreateSession("perm-shell")
      return (params: any) => (bridge as any).handlePermissionRequest(s, params)
    }
    const allowAll = [{ action: "*", resource: "*", effect: "allow" }]
    const denyRm = { action: "shell", resource: "rm *", effect: "deny" }

    test("is asked when no shell rule can deny", async () => {
      const ask = bridgeWithRules(() => allowAll)
      expect(await ask(unanalyzable)).toEqual({ outcome: "selected", optionId: "allow_once" })
    })

    test("is refused when the agent has a shell deny rule", async () => {
      const ask = bridgeWithRules(() => [...allowAll, denyRm])
      expect(await ask(unanalyzable)).toEqual({ outcome: "selected", optionId: "reject_once" })
    })

    test("is refused when the session has a shell deny rule", async () => {
      const ask = bridgeWithRules(() => allowAll, [denyRm])
      expect(await ask(unanalyzable)).toEqual({ outcome: "selected", optionId: "reject_once" })
    })

    test("is refused when the rules cannot be read", async () => {
      const ask = bridgeWithRules(() => {
        throw new Error("agent lookup failed")
      })
      expect(await ask(unanalyzable)).toEqual({ outcome: "selected", optionId: "reject_once" })
    })
  })

  test("there is no auto-approve path: with no agent snapshot the request is refused", async () => {
    const { seen, ask } = bridgeWithAgent(undefined)
    expect(await ask(request)).toEqual({ outcome: "selected", optionId: "reject_once" })
    expect(seen).toEqual([])
  })
})
