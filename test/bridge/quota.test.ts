import { describe, expect, test } from "bun:test"
import { quotaBucketForModel } from "../../src/bridge/access.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, providerErrorOf, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

describe("which quota pool a model draws from", () => {
  test.each([
    { model: "claude-opus-5-5", bucket: "claude-gpt" },
    { model: "claude-sonnet-5-5", bucket: "claude-gpt" },
    { model: "claude-opus-5-5-medium", bucket: "claude-gpt" },
    { model: "gpt-oss-120b-medium", bucket: "claude-gpt" },
    { model: "gemini-4-neon", bucket: "gemini" },
    { model: "gemini-4-hydrogen-high", bucket: "gemini" },
    { model: "gemini-pro-orchestrator-neon", bucket: "gemini" },
    { model: "gemini-3.8-flash", bucket: "gemini" },
    { model: "some-future-model", bucket: "other" },
    { model: "", bucket: "other" },
  ])("'$model' draws from $bucket", ({ model, bucket }) => {
    expect(quotaBucketForModel(model)).toBe(bucket)
  })
})

describe("a quota error halts the turn, not the session", () => {
  const SESSION = "ses-quota-1"

  /** A bridge whose first prompt is refused for quota, after which the conversation has had that one turn. */
  async function afterQuotaStop() {
    const procs: any[] = []
    let exhausted = true
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: () => {
        const proc = fakeAcpProcess({
          sessionId: "acp-quota-1",
          prompt: () => {
            if (!exhausted) return { stopReason: "end_turn" }
            exhausted = false
            throw new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached")
          },
        })
        procs.push(proc)
        return proc
      },
    })
    const parts = await runTurn(bridge, "claude-opus-5-5", SESSION, "hello claude")
    return { bridge, procs, parts, promptsBefore: procs[0]._state.prompts.length }
  }

  test("OpenCode gets its own quota error, which it never retries", async () => {
    const { bridge, parts } = await afterQuotaStop()
    expect(providerErrorOf(parts)).toMatchObject({
      statusCode: 402,
      isRetryable: false,
      message: expect.stringContaining("quota"),
    })
    await bridge.disposeAll()
  })

  test("the process, the agy session id and its stored id all survive", async () => {
    const { bridge, procs } = await afterQuotaStop()
    const session = (bridge as any).getOrCreateSession(SESSION)
    expect({
      procs: procs.length,
      installed: session.proc === procs[0],
      open: !session.proc.isClosed,
      disposed: procs[0].disposed,
      acpSessionId: session.acpSessionId,
      stored: await (bridge as any).runStorageGet(SESSION),
    }).toEqual({
      procs: 1,
      installed: true,
      open: true,
      disposed: false,
      acpSessionId: "acp-quota-1",
      stored: "acp-quota-1",
    })
    await bridge.disposeAll()
  })

  test("a retry on the same pool is not gated locally: it reaches agy, which owns the quota window", async () => {
    const { bridge, procs, promptsBefore } = await afterQuotaStop()
    const parts = await runTurn(bridge, "claude-sonnet-5-5", SESSION, "hello sonnet")
    expect(providerErrorOf(parts)).toBeUndefined()
    expect({
      procs: procs.length,
      newPrompts: procs[0]._state.prompts.length - promptsBefore,
      block: bridge.getAccessBlock(),
    }).toEqual({ procs: 1, newPrompts: 1, block: undefined })
    await bridge.disposeAll()
  })

  test("the other pool proceeds immediately on the same live session", async () => {
    const { bridge, procs, promptsBefore } = await afterQuotaStop()
    const parts = await runTurn(bridge, "gemini-4-hydrogen", SESSION, "hello gemini")
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
    expect(providerErrorOf(parts)).toBeUndefined()
    const session = (bridge as any).getOrCreateSession(SESSION)
    expect({
      procs: procs.length,
      installed: session.proc === procs[0],
      newPrompts: procs[0]._state.prompts.length - promptsBefore,
      setModels: procs[0]._state.setModels,
    }).toMatchObject({
      procs: 1,
      installed: true,
      newPrompts: 1,
      setModels: expect.arrayContaining(["gemini-4-hydrogen-high"]),
    })
    await bridge.disposeAll()
  })
})
