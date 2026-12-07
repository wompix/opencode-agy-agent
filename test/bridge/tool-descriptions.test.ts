import { expect, test } from "bun:test"
import { buildDescriptors } from "../../src/bridge/tools.js"

test("relayed tools keep OpenCode's own descriptions; subagent adds only the rule the relay enforces", () => {
  const { mcpDescriptors } = buildDescriptors(
    {
      execute: { description: "Run Code Mode JavaScript.", input: {} },
      subagent: { description: "Start a subagent. Available subagents: architect, tester.", input: {} },
    },
    false,
  )
  const byName = Object.fromEntries(mcpDescriptors.map((d) => [d.name, d.description]))
  expect(byName.execute).toBe("Run Code Mode JavaScript.")
  expect(byName.subagent).toStartWith("Start a subagent. Available subagents: architect, tester.")
  expect(byName.subagent).toContain("cannot run on an antigravity model")
  expect(byName.subagent).not.toContain("explore")
})
