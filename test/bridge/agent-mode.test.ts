import { describe, expect, test } from "bun:test"
import { modeForAgent } from "../../src/bridge/permissions.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

describe("which agy mode an OpenCode agent runs in", () => {
  test.each([
    ["plan", "plan"],
    ["build", "default"],
    ["general", "default"],
    ["explore", "default"],
    [undefined, "default"],
    ["", "default"],
  ] as const)("agent %p runs agy in %p", (agent, mode) => {
    expect(modeForAgent(agent)).toBe(mode)
  })
})

describe("agy's mode follows the OpenCode agent", () => {
  function setup(opts: { failMode?: boolean } = {}) {
    const modeCalls: string[] = []
    /** ACP updates agy sends during the next prompt, then cleared. */
    let nextUpdates: any[] = []
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: (options) =>
        fakeAcpProcess(
          {
            sessionId: "acp-mode",
            setConfigOption: (_sid, id, value) => {
              if (id !== "mode") return {}
              if (opts.failMode) throw new Error("mode rejected")
              modeCalls.push(value)
              return {}
            },
            prompt: ({ sid }) => {
              for (const update of nextUpdates) options.onUpdate?.(sid, update)
              nextUpdates = []
              return { stopReason: "end_turn" }
            },
          },
          options,
        ),
    })
    const turn = (agent: string, text = "hi", updates: any[] = []) => {
      nextUpdates = updates
      bridge.updateContextSnapshot("mode-1", { systemText: "", agent, tools: {} })
      return runTurn(bridge, "gemini-4-neon", "mode-1", text)
    }
    return { modeCalls, turn }
  }

  test.each([
    { agent: "plan", mode: "plan" },
    { agent: "build", mode: "default" },
  ])("the $agent agent runs agy in $mode mode", async ({ agent, mode }) => {
    const t = setup()
    await t.turn(agent)
    expect(t.modeCalls).toEqual([mode])
  })

  test("the mode is re-applied only when the agent changes", async () => {
    const t = setup()
    await t.turn("build")
    await t.turn("build", "again")
    await t.turn("plan", "plan it")
    await t.turn("plan", "still planning")
    await t.turn("build", "back")
    expect(t.modeCalls).toEqual(["default", "plan", "default"])
  })

  describe("when agy changes the mode itself", () => {
    const leaveForDefault = {
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "mode", currentValue: "default", options: [{ value: "default" }, { value: "plan" }] }],
    }

    test.each<{ name: string; update: object; modeCalls: string[] }>([
      {
        name: "leaving plan (current_mode_update) makes the next plan turn set plan again",
        update: { sessionUpdate: "current_mode_update", currentModeId: "default" },
        modeCalls: ["plan", "plan"],
      },
      {
        name: "leaving plan (config_option_update) is handled the same way",
        update: leaveForDefault,
        modeCalls: ["plan", "plan"],
      },
      {
        name: "confirming the mode the plugin set changes nothing",
        update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
        modeCalls: ["plan"],
      },
    ])("$name", async ({ update, modeCalls }) => {
      const t = setup()
      await t.turn("plan", "plan it", [update])
      await t.turn("plan", "still planning")
      expect(t.modeCalls).toEqual(modeCalls)
    })
  })

  describe("when agy rejects the mode switch", () => {
    test("into plan, the turn fails instead of running unrestricted", async () => {
      const t = setup({ failMode: true })
      await expect(t.turn("plan")).rejects.toThrow(/plan mode: mode rejected/)
    })

    test("to default, the turn still runs (an agy without the option still works)", async () => {
      const t = setup({ failMode: true })
      const outcome = partsOutcome(await t.turn("build"))
      expect(outcome.map(([kind]) => kind)).not.toContain("error")
      expect(outcome.at(-1)).toEqual(["finish", "stop"])
    })
  })
})
