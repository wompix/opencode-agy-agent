import { describe, expect, test } from "bun:test"
import { type OpenCodeRequest, toOpenCodeRequest } from "../../src/bridge/permissions.js"

const CWD = "/work/proj"
const request = (toolCall: object) => toOpenCodeRequest({ options: [], toolCall } as any, CWD)

describe("agy requests use OpenCode's own permission actions", () => {
  test.each<{ name: string; toolCall: object; expected: OpenCodeRequest }>([
    {
      name: "a file edit inside the project asks as `edit` with a relative path, and 'always' saves `*` like OpenCode",
      toolCall: { kind: "edit", locations: [{ path: "/work/proj/src/a.ts" }] },
      expected: { action: "edit", resources: ["src/a.ts"], save: ["*"] },
    },
    {
      name: "an edit outside the project keeps the absolute path and saves only that path",
      toolCall: { kind: "edit", locations: [{ path: "/etc/hosts" }] },
      expected: { action: "edit", resources: ["/etc/hosts"], save: ["/etc/hosts"] },
    },
    {
      name: "a command asks as `shell` with agy's exact CommandLine, and saves OpenCode's own pattern for it",
      toolCall: { kind: "execute", title: "Run tests", rawInput: { CommandLine: "bun test", WaitMsBeforeAsync: 5000 } },
      expected: { action: "shell", resources: ["bun test"], save: ["bun test *"] },
    },
  ])("$name", ({ toolCall, expected }) => {
    expect(request(toolCall)).toEqual(expected)
  })

  test.each<{ name: string; toolCall: object; expected: object }>([
    {
      name: "delete is an edit",
      toolCall: { kind: "delete", locations: [{ path: "/work/proj/old.txt" }] },
      expected: { action: "edit" },
    },
    {
      name: "move is an edit",
      toolCall: { kind: "move", locations: [{ path: "/work/proj/x" }] },
      expected: { action: "edit" },
    },
    {
      name: "a read asks as `read` with a relative path",
      toolCall: { kind: "read", locations: [{ path: "/work/proj/package.json" }] },
      expected: { action: "read", resources: ["package.json"] },
    },
    { name: "a search asks as `grep`", toolCall: { kind: "search", title: "TODO" }, expected: { action: "grep" } },
    {
      name: "a fetch asks as `webfetch` with the URL",
      toolCall: { kind: "fetch", rawInput: { Url: "https://example.com" } },
      expected: { action: "webfetch", resources: ["https://example.com"] },
    },
    {
      name: "a kind OpenCode has no action for stays namespaced",
      toolCall: { kind: "other", name: "browser_click", title: "Click" },
      expected: { action: "antigravity.other" },
    },
  ])("$name", ({ toolCall, expected }) => {
    expect(request(toolCall)).toMatchObject(expected)
  })

  test("an edit without a path is refused", () => {
    expect(request({ kind: "edit", title: "edit something" })).toBeUndefined()
  })
})
