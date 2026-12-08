import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { isHumanDriven, isPersonsPrompt, notHumanDrivenMessage } from "../../src/bridge/human.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, readStreamParts } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

describe("isHumanDriven (R10 policy)", () => {
  test.each([
    ["a typed prompt", { kind: "primary", promptMetadata: undefined }, true],
    ["a typed prompt with unrelated metadata", { kind: "primary", promptMetadata: { client: "tui" } }, true],
    ["a request with no kind header", { kind: undefined, promptMetadata: undefined }, true],
    [
      "a scheduled automation",
      { kind: "primary", promptMetadata: { automation: { id: "a1", name: "nightly" } } },
      false,
    ],
    ["an event watch", { kind: "primary", promptMetadata: { source: "console.watch", events: ["e1"] } }, false],
    ["OpenCode's programmatic generate", { kind: "generate", promptMetadata: undefined }, false],
    ["a compaction request", { kind: "compaction", promptMetadata: undefined }, false],
    ["a title request", { kind: "title", promptMetadata: undefined }, false],
    ["a subagent session", { kind: "primary", promptMetadata: undefined, childSession: true }, false],
  ] as const)("%s -> allowed: %p", (_label, origin, allowed) => {
    expect(isHumanDriven({ childSession: false, ...origin }).allowed).toBe(allowed)
  })

  test("the refusal names its source", () => {
    const check = isHumanDriven({
      kind: "primary",
      promptMetadata: { automation: { name: "nightly" } },
      childSession: false,
    })
    expect(check).toEqual({ allowed: false, source: 'the automation "nightly"' })
    expect(notHumanDrivenMessage('the automation "nightly"')).toBe(
      'Antigravity is only used for prompts a person sends, and this one came from the automation "nightly", so ' +
        "nothing was sent to Antigravity. Use a model from another provider for unattended work and for subagents.",
    )
  })
})

describe("the registry refuses requests no person sent", () => {
  function rig(sessionInfo?: (sessionID: string) => unknown) {
    const procs: any[] = []
    const ctx = fakeBridgeContext()
    if (sessionInfo) ctx.session.get = ({ sessionID }: any) => Effect.sync(() => sessionInfo(sessionID))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: () => {
        const proc = fakeAcpProcess()
        procs.push(proc)
        return proc
      },
    })
    const turn = async (sid: string, kind = "primary") => {
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": kind },
      } as any)
      return readStreamParts(stream as any)
    }
    const text = (parts: any[]) =>
      parts
        .filter((p) => p.type === "text-delta")
        .map((p) => p.delta)
        .join("")
    return { bridge, procs, turn, text }
  }

  test.each([
    { name: "no session header", headers: {} },
    { name: "an empty session header", headers: { "x-opencode-session-id": "" } },
  ])("a request with $name never starts agy, and no shared stand-in session is made", async ({ headers }) => {
    const t = rig()
    const { stream } = await t.bridge.createLanguageModel("gemini-4-neon").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      headers,
    } as any)
    const parts = await readStreamParts(stream as any)
    expect(t.procs).toHaveLength(0)
    expect(t.text(parts)).toContain("did not say which conversation it belongs to")
    expect((t.bridge as any).sessions.size).toBe(0)
  })

  test("an automation prompt never starts agy", async () => {
    const t = rig()
    t.bridge.notePromptMetadata("auto-1", { automation: { name: "nightly" } })
    const parts = await t.turn("auto-1")
    expect(t.procs).toHaveLength(0)
    expect(t.text(parts)).toContain('came from the automation "nightly"')
    await t.bridge.disposeAll()
  })

  test("a generate request never starts agy", async () => {
    const t = rig()
    await t.turn("gen-1", "generate")
    expect(t.procs).toHaveLength(0)
    await t.bridge.disposeAll()
  })

  test("the person's next typed prompt in the same session goes through", async () => {
    const t = rig()
    t.bridge.notePromptMetadata("mix-1", { automation: { name: "nightly" } })
    await t.turn("mix-1")
    t.bridge.notePromptMetadata("mix-1", undefined)
    const parts = await t.turn("mix-1")
    expect(t.procs).toHaveLength(1)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    await t.bridge.disposeAll()
  })

  test("a refused request does not end the person's running turn", async () => {
    let release!: () => void
    const procs: any[] = []
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: () => {
        const proc = fakeAcpProcess({
          prompt: () => new Promise((r) => (release = () => r({ stopReason: "end_turn" }))),
        })
        procs.push(proc)
        return proc
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = (kind: string) => ({ "x-opencode-session-id": "keep-1", "x-opencode-request-kind": kind })
    const running = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "work" }] }],
      headers: headers("primary"),
    } as any)
    const reading = readStreamParts(running.stream as any)
    await new Promise((r) => setTimeout(r, 20))
    await readStreamParts(
      (
        await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
          headers: headers("generate"),
        } as any)
      ).stream as any,
    )
    release()
    const parts = await reading
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(parts.some((p) => p.type === "error")).toBe(false)
    await bridge.disposeAll()
  })

  test("a subagent child session never starts agy, and says to pick another model for subagents", async () => {
    const t = rig((sid) => (sid === "child-1" ? { id: sid, parentID: "ses_parent" } : { id: sid }))
    const parts = await t.turn("child-1")
    expect(t.procs).toHaveLength(0)
    expect(t.text(parts)).toContain("a subagent session")
    expect(t.text(parts)).toContain("for subagents")
    await t.bridge.disposeAll()
  })

  test("a fork (a separate `fork` field, no parentID) is the person's own conversation and goes through", async () => {
    const t = rig((sid) => ({
      id: sid,
      fork: { sessionID: "ses_source", boundary: { type: "through", messageID: "m" } },
    }))
    const parts = await t.turn("fork-1")
    expect(t.procs).toHaveLength(1)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    await t.bridge.disposeAll()
  })

  test("a session lookup that keeps failing is refused, saying nothing was sent (R10 fails closed)", async () => {
    const t = rig(() => {
      throw new Error("lookup failed")
    })
    const parts = await t.turn("lookup-1")
    expect(t.procs).toHaveLength(0)
    expect(t.text(parts)).toContain("could not confirm that you sent this message")
    await t.bridge.disposeAll()
  })

  test("a lookup that fails once is tried again, and the person's message goes through", async () => {
    let failures = 1
    const t = rig((sid) => {
      if (failures-- > 0) throw new Error("momentary")
      return { id: sid }
    })
    await t.turn("lookup-2")
    expect(t.procs).toHaveLength(1)
    await t.bridge.disposeAll()
  })
})

describe("a new agy turn starts only from a message a person wrote (R10)", () => {
  test.each([
    ["the person's own message", { type: "user" }, true],
    ["no such message stored (a failed lookup is refused before this is asked)", undefined, true],
    ["OpenCode's continuation after an output limit", { type: "synthetic" }, false],
    ["OpenCode's resume after a restart", { type: "synthetic", description: "Continuing after restart" }, false],
  ] as const)("%s", (_label, latest, allowed) => {
    expect(isPersonsPrompt(latest).allowed).toBe(allowed)
  })

  test("the refusal names OpenCode and its description", () => {
    const check = isPersonsPrompt({ type: "synthetic", description: "Continuing after restart" })
    expect(check.allowed ? "" : notHumanDrivenMessage(check.source)).toContain(
      'came from OpenCode itself ("Continuing after restart")',
    )
  })

  function rig(stored: () => unknown[]) {
    const procs: any[] = []
    const ctx = fakeBridgeContext()
    ctx.session.context = () => Effect.sync(stored)
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: () => {
        const proc = fakeAcpProcess()
        procs.push(proc)
        return proc
      },
    })
    const turn = async (sid: string) => {
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Your last response hit the output token limit" }] }],
        headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
      } as any)
      return readStreamParts(stream as any)
    }
    return { bridge, procs, turn }
  }

  test("OpenCode's own message after an agy reply never reaches agy", async () => {
    const t = rig(() => [
      { type: "user", text: "write the report" },
      { type: "assistant" },
      { type: "synthetic", text: "Your last response hit the output token limit" },
    ])
    const parts = await t.turn("synthetic-1")
    expect(t.procs).toHaveLength(0)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("not_human_driven")
    await t.bridge.disposeAll()
  })

  test("the person's message after OpenCode's own goes through", async () => {
    const t = rig(() => [
      { type: "synthetic", text: "Continuing after restart" },
      { type: "assistant" },
      { type: "user", text: "carry on" },
    ])
    const parts = await t.turn("synthetic-2")
    expect(t.procs).toHaveLength(1)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    await t.bridge.disposeAll()
  })
})

describe("OpenCode's restart resume, when the stored-message lookup fails (R10 fallback)", () => {
  const restart = "The server restarted while you were working. Continue from where you left off."
  const turn = async (lastText: string) => {
    const procs: any[] = []
    const ctx = fakeBridgeContext()
    ctx.session.context = () => Effect.fail(new Error("lookup unavailable"))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: () => {
        const proc = fakeAcpProcess()
        procs.push(proc)
        return proc
      },
    })
    const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "write the report" }] },
        { role: "assistant", content: [{ type: "text", text: "Working on it" }] },
        { role: "user", content: [{ type: "text", text: lastText }] },
      ],
      headers: { "x-opencode-session-id": `restart-${lastText.length}` },
    } as any)
    const parts = await readStreamParts(stream as any)
    await bridge.disposeAll()
    return { procs, parts }
  }

  test("is refused by its wording, whatever the turn before it was", async () => {
    const { procs, parts } = await turn(restart)
    expect(procs).toHaveLength(0)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("not_human_driven")
  })

  test("a person's message cannot be confirmed either, so it is refused and can be sent again (R10 fails closed)", async () => {
    const { procs, parts } = await turn("carry on please")
    expect(procs).toHaveLength(0)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("not_confirmed")
  })
})
