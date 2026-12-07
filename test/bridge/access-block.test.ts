import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  type AccessBlock,
  askToRetryAfterBlock,
  KEEP_PAUSED_CHOICE,
  RETRY_CHOICE,
  RETRY_FIELD,
  type RetryFormDeps,
  type RetryFormState,
} from "../../src/bridge/access.js"
import { ACCESS_DENIED_MESSAGE, accessBlockedMessage, SIGNED_OUT_MESSAGE } from "../../src/bridge/messages.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import {
  BRIDGE_TEST_CWD,
  fakeBridgeContext,
  partsOutcome,
  providerErrorOf,
  runTurn,
} from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

const BLOCK: AccessBlock = { reason: "PERMISSION_DENIED (code 403)", since: 1 }
const DENIED = BLOCK.reason
const BLOCKED_STORAGE = { "opencode-agy-agent:blocked": BLOCK }

const open: SessionBridgeManager[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((bridge) => bridge.disposeAll()))
  resetSharedCatalogForTests()
})

/** A bridge over `ctx` whose agy children are recorded, with the model lists it would discover. */
function recordingBridge(ctx = fakeBridgeContext(), proc: () => any = () => fakeAcpProcess()) {
  const procs: any[] = []
  const discoveries: string[] = []
  const bridge = new SessionBridgeManager(ctx, BRIDGE_TEST_CWD, {
    createProc: () => {
      const created = proc()
      procs.push(created)
      return created
    },
    discoverModels: async (cwd) => {
      discoveries.push(cwd)
      return []
    },
  })
  open.push(bridge)
  return { bridge, procs, discoveries }
}

function formDeps(script: readonly RetryFormState[], opts: { failCreate?: boolean } = {}) {
  const created: any[] = []
  const cancelled: string[] = []
  let polls = 0
  const deps: RetryFormDeps = {
    create: async (input) => {
      if (opts.failCreate) throw new Error("no forms here")
      created.push(input)
      return { id: "form-1" }
    },
    state: async () => script[Math.min(polls++, script.length - 1)] as RetryFormState,
    cancel: async ({ formID }) => {
      cancelled.push(formID)
    },
    changed: async () => true,
  }
  return { deps, created, cancelled, polls: () => polls }
}

describe("asking a person whether to try again after a refusal", () => {
  test("an explicit 'Try again' is the only yes", async () => {
    const f = formDeps([
      { status: "pending" },
      { status: "pending" },
      { status: "answered", answer: { [RETRY_FIELD]: RETRY_CHOICE } },
    ])
    expect(await askToRetryAfterBlock(f.deps, "ses-1", BLOCK)).toBe(true)
    expect(f.polls()).toBe(3)
    expect(f.created[0].fields[0]).toMatchObject({
      key: RETRY_FIELD,
      options: [{ value: KEEP_PAUSED_CHOICE }, { value: RETRY_CHOICE }],
      description: expect.stringContaining(BLOCK.reason),
    })
  })

  test.each([
    { name: "Keep paused", final: { status: "answered", answer: { [RETRY_FIELD]: KEEP_PAUSED_CHOICE } } },
    { name: "an empty answer", final: { status: "answered", answer: {} } },
    { name: "a dismissed form", final: { status: "cancelled" } },
  ] as const)("$name keeps the block", async ({ final }) => {
    const f = formDeps([final as RetryFormState])
    expect(await askToRetryAfterBlock(f.deps, "ses-1", BLOCK)).toBe(false)
  })

  test("aborting the turn cancels the form and keeps the block", async () => {
    const f = formDeps([{ status: "pending" }])
    const ac = new AbortController()
    ac.abort()
    expect(await askToRetryAfterBlock(f.deps, "ses-1", BLOCK, ac.signal)).toBe(false)
    expect(f.cancelled).toEqual(["form-1"])
  })

  test("a host that cannot show the form keeps the block", async () => {
    const f = formDeps([], { failCreate: true })
    expect(await askToRetryAfterBlock(f.deps, "ses-1", BLOCK)).toBe(false)
  })
})

describe("a persisted block meets a turn", () => {
  /** A bridge holding the persisted block, whose host answers the retry form with `answer` (or has no form API). */
  function blockedBridge(answer?: string) {
    const ctx = fakeBridgeContext(BLOCKED_STORAGE)
    const forms: any[] = []
    if (answer !== undefined) {
      ctx.session.form = {
        create: (input: any) =>
          Effect.sync(() => {
            forms.push(input)
            return { id: `form-${forms.length}` }
          }),
        get: () => Effect.succeed({ state: { status: "answered", answer: { [RETRY_FIELD]: answer } } }),
        cancel: () => Effect.void,
      }
    }
    return { ...recordingBridge(ctx), forms }
  }

  test("'Try again' clears the block and sends the message exactly once", async () => {
    const t = blockedBridge(RETRY_CHOICE)
    const parts = await runTurn(t.bridge, "gemini-4-neon", "blk-1", "hello")
    expect(t.forms).toHaveLength(1)
    expect(t.bridge.getAccessBlock()).toBeUndefined()
    expect(t.procs).toHaveLength(1)
    expect(t.procs[0]._state.prompts).toHaveLength(1)
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
  })

  test("'Keep paused' sends nothing to agy and explains how to continue", async () => {
    const t = blockedBridge(KEEP_PAUSED_CHOICE)
    const parts = await runTurn(t.bridge, "gemini-4-neon", "blk-1", "hello")
    expect(t.forms).toHaveLength(1)
    expect(t.procs).toHaveLength(0)
    expect(t.bridge.getAccessBlock()).toBeDefined()
    // OpenCode's own auth error, which it never retries, carrying the explanation.
    expect(providerErrorOf(parts)).toMatchObject({
      statusCode: 403,
      isRetryable: false,
      message: accessBlockedMessage(t.bridge.getAccessBlock()!),
    })
    expect(providerErrorOf(parts)?.message).toContain('choose "Try again"')
  })

  test("without OpenCode's form API the block simply holds", async () => {
    const t = blockedBridge()
    await runTurn(t.bridge, "gemini-4-neon", "blk-1", "hello")
    expect(t.procs).toHaveLength(0)
    expect(t.bridge.getAccessBlock()).toBeDefined()
  })

  test("a paused account streams only OpenCode's auth error, with no text a history scan could mistake for a turn", async () => {
    const { bridge, procs } = recordingBridge()
    ;(bridge as any).tripAccessBlock(DENIED)
    const parts = await runTurn(bridge, "gemini-4-neon", "ses-local-marker", "hello")
    expect(procs).toHaveLength(0)
    expect(providerErrorOf(parts)).toMatchObject({ statusCode: 403, isRetryable: false })
    expect(partsOutcome(parts).filter(([type]) => type === "text")).toEqual([])
  })

  test("model discovery never launches agy for a blocked account", async () => {
    const t = recordingBridge(fakeBridgeContext(BLOCKED_STORAGE))
    await t.bridge.refreshModels({ force: true })
    await t.bridge.refreshModelsInBackground({ force: true })
    expect(t.discoveries).toEqual([])
  })
})

describe("a block tripped while a follow-up waits for the settling prompt", () => {
  const SESSION = "ses-recheck-1"

  /** A live session whose follow-up on gemini waits on the settling barrier, until the block trips and the barrier opens. */
  async function followUpRefusedWhileSettling() {
    const proc = fakeAcpProcess({ sessionId: "acp-recheck-1" })
    const { bridge } = recordingBridge(fakeBridgeContext(), () => proc)
    const session = (bridge as any).getOrCreateSession(SESSION)
    session.proc = proc
    session.acpSessionId = "acp-recheck-1"
    ;(bridge as any).procs.track(proc)
    let releaseSettling!: () => void
    session.settlingPrompt = new Promise<void>((r) => {
      releaseSettling = r
    })

    const followUp = runTurn(bridge, "gemini-4-neon", SESSION, "follow-up gemini")
    await new Promise((r) => setTimeout(r, 50))
    const promptsWhileWaiting = proc._state.prompts.length
    ;(bridge as any).tripAccessBlock(DENIED) // the settling prompt hit an access-level failure while we waited
    releaseSettling()
    return { bridge, proc, promptsWhileWaiting, parts: await followUp }
  }

  test("the follow-up is refused and nothing was sent to agy", async () => {
    const { proc, promptsWhileWaiting, parts } = await followUpRefusedWhileSettling()
    expect(providerErrorOf(parts)).toMatchObject({ statusCode: 403, isRetryable: false })
    expect(promptsWhileWaiting).toBe(0)
    expect(proc._state.prompts).toHaveLength(0)
  })

  test("an access block is account-wide: no other pool proceeds while it stands", async () => {
    const { bridge, proc } = await followUpRefusedWhileSettling()
    const parts = await runTurn(bridge, "claude-opus-5-5", SESSION, "hello claude")
    expect(providerErrorOf(parts)).toMatchObject({ statusCode: 403, isRetryable: false })
    expect(proc._state.prompts).toHaveLength(0)
  })

  test("after an explicit clear, traffic resumes on the same live session", async () => {
    const { bridge, proc } = await followUpRefusedWhileSettling()
    await bridge.clearAccessBlock()
    const parts = await runTurn(bridge, "claude-opus-5-5", SESSION, "hello claude")
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
    expect(proc._state.prompts).toHaveLength(1)
  })
})

describe("agy refuses a turn", () => {
  test("a refusal trips the block with the pinned wording", async () => {
    const { bridge } = recordingBridge(fakeBridgeContext(), () =>
      fakeAcpProcess({ prompt: new Error("PERMISSION_DENIED (code 403)") }),
    )
    const parts = await runTurn(bridge, "gemini-4-neon", "deny-1", "hello")
    expect(providerErrorOf(parts)).toMatchObject({
      statusCode: 403,
      isRetryable: false,
    })
    expect(providerErrorOf(parts)?.message).toStartWith(ACCESS_DENIED_MESSAGE)
    expect(ACCESS_DENIED_MESSAGE).toContain("Nothing is retried automatically")
    expect(bridge.getAccessBlock()?.reason).toContain("PERMISSION_DENIED")
  })

  test("a signed-out agy gets a sign-in hint instead of a raw protocol error", async () => {
    const { bridge } = recordingBridge(fakeBridgeContext(), () => {
      const proc = fakeAcpProcess()
      proc.authenticate = async () => {
        throw new Error("Authentication required")
      }
      return proc
    })
    const parts = await runTurn(bridge, "gemini-4-neon", "out-1", "hello")
    expect(providerErrorOf(parts)).toMatchObject({ statusCode: 401, isRetryable: false, message: SIGNED_OUT_MESSAGE })
    expect(bridge.getAccessBlock()).toBeUndefined() // signing in again is enough: nothing is blocked
  })
})

describe("a refusal tears the session down and blocks every pool", () => {
  const SESSION = "ses-fatal-1"

  async function afterRefusal() {
    const { bridge, procs } = recordingBridge(fakeBridgeContext(), () =>
      fakeAcpProcess({
        sessionId: "acp-fatal-1",
        prompt: new Error("API error (attempt 1): PERMISSION_DENIED (code 403): access denied"),
      }),
    )
    const parts = await runTurn(bridge, "gemini-4-neon", SESSION, "hello")
    return { bridge, procs, parts }
  }

  test("OpenCode gets its own auth error, which it never retries", async () => {
    const { parts } = await afterRefusal()
    expect(providerErrorOf(parts)).toMatchObject({ statusCode: 403, isRetryable: false })
  })

  test("the process is killed and the agy session id and its stored id are cleared", async () => {
    const { bridge, procs } = await afterRefusal()
    const session = (bridge as any).getOrCreateSession(SESSION)
    expect({
      proc: session.proc,
      acpSessionId: session.acpSessionId,
      killed: procs[0].isClosed,
      stored: await (bridge as any).runStorageGet(SESSION),
      blocked: bridge.getAccessBlock() !== undefined,
    }).toEqual({ proc: undefined, acpSessionId: undefined, killed: true, stored: undefined, blocked: true })
  })

  test.each([{ model: "claude-opus-5-5" }, { model: "gemini-4-neon" }])(
    "$model is refused without reaching agy",
    async ({ model }) => {
      const { bridge, procs } = await afterRefusal()
      const parts = await runTurn(bridge, model, SESSION, "hello again")
      expect(providerErrorOf(parts)).toMatchObject({ statusCode: 403, isRetryable: false })
      expect(procs).toHaveLength(1)
    },
  )

  test("it is terminal: later turns still refuse, and only an explicit clear reopens traffic", async () => {
    const { bridge } = await afterRefusal()
    await new Promise((r) => setTimeout(r, 30))
    const still = await runTurn(bridge, "gemini-4-neon", SESSION, "still blocked?")
    expect(providerErrorOf(still)).toMatchObject({ statusCode: 403 })
    await bridge.clearAccessBlock()
    expect(bridge.getAccessBlock()).toBeUndefined()
  })
})

describe("what a tripped block carries", () => {
  test("a reason and a start, and no expiry instant: it is terminal by design", () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    ;(bridge as any).tripAccessBlock("PERMISSION_DENIED (code 403)")
    const block = bridge.getAccessBlock()
    expect({ reason: block?.reason, keys: Object.keys(block ?? {}).sort() }).toEqual({
      reason: "PERMISSION_DENIED (code 403)",
      keys: ["reason", "since"],
    })
  })

  test("a fresh bridge has no block", () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    expect(bridge.getAccessBlock()).toBeUndefined()
  })
})
