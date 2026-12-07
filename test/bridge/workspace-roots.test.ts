import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

function rig(opts: { references?: () => unknown; agyAdvertisesRoots?: boolean; storage?: Record<string, unknown> }) {
  const ctx = fakeBridgeContext(opts.storage)
  if (opts.references) ctx.reference = { list: () => Effect.sync(opts.references!) }
  const procs: any[] = []
  const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
    createProc: () => {
      const proc = fakeAcpProcess()
      proc.supportsAdditionalDirectories = opts.agyAdvertisesRoots ?? true
      procs.push(proc)
      return proc
    },
  })
  return {
    bridge,
    turn: () => runTurn(bridge, "gemini-4-neon", "roots-1", "hi"),
    /** The `session/new` or `session/resume` the turn made. */
    get sessionParams() {
      return procs[0]._state.sessionParams[0]
    },
  }
}

const refs = (...paths: string[]) => ({
  data: paths.map((p, i) => ({ name: `ref${i}`, path: p, source: { type: "local", path: p } })),
})

describe("OpenCode references become agy workspace roots", () => {
  test("absolute reference paths are sent as additionalDirectories on session/new, once each", async () => {
    const t = rig({ references: () => refs("/work/docs", "/work/lib", "/work/docs") })
    await t.turn()
    expect(t.sessionParams).toMatchObject({ method: "new", additionalDirectories: ["/work/docs", "/work/lib"] })
    await t.bridge.disposeAll()
  })

  test("they are sent on session/resume too, so a resumed session keeps the same roots", async () => {
    const t = rig({
      references: () => refs("/work/docs"),
      storage: { "opencode-agy-agent:session:roots-1": "agy-stored-id" },
    })
    await t.turn()
    expect(t.sessionParams).toMatchObject({
      method: "resume",
      sessionId: "agy-stored-id",
      additionalDirectories: ["/work/docs"],
    })
    await t.bridge.disposeAll()
  })

  test.each([
    {
      name: "the session's own directory and relative paths are not extra roots",
      references: () => refs("/tmp/acp-test-dir", "relative/dir", "/work/ok"),
      agyAdvertisesRoots: true,
      roots: ["/work/ok"],
    },
    {
      name: "nothing is sent when agy does not advertise the capability",
      references: () => refs("/work/docs"),
      agyAdvertisesRoots: false,
      roots: [],
    },
  ])("$name", async ({ references, agyAdvertisesRoots, roots }) => {
    const t = rig({ references, agyAdvertisesRoots })
    await t.turn()
    expect(t.sessionParams.additionalDirectories ?? []).toEqual(roots)
    await t.bridge.disposeAll()
  })

  test("a failing reference lookup never blocks the turn, and no roots are sent", async () => {
    const t = rig({
      references: () => {
        throw new Error("references unavailable")
      },
    })
    expect(partsOutcome(await t.turn()).at(-1)).toEqual(["finish", "stop"])
    expect(t.sessionParams.additionalDirectories ?? []).toEqual([])
    await t.bridge.disposeAll()
  })
})
