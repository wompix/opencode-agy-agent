import { describe, expect, test } from "bun:test"
import { mapNativeToolName } from "../../src/bridge/tools.js"

describe("which OpenCode card an agy tool shows as", () => {
  test.each([
    { agy: "bash", card: "bash" },
    { agy: "shell", card: "bash" },
    { agy: "run_command", card: "bash" },
    { agy: "execute", card: "bash" },
    { agy: "  BASH  ", card: "bash" },
    { agy: "read_file", card: "read" },
    { agy: "view_file", card: "read" },
    { agy: "write_to_file", card: "write" },
    { agy: "edit_file", card: "edit" },
    { agy: "str_replace", card: "edit" },
    { agy: "replace_file_content", card: "edit" },
    { agy: "multi_replace_file_content", card: "edit" },
    { agy: "grep", card: "grep" },
    { agy: "grep_search", card: "grep" },
    { agy: "ls", card: "glob" },
    { agy: "find_by_name", card: "glob" },
    { agy: "list_dir", card: "glob" },
    { agy: "read_url_content", card: "webfetch" },
    { agy: "search_web", card: "websearch" },
  ])("'$agy' shows as $card", ({ agy, card }) => {
    expect(mapNativeToolName(agy)).toBe(card)
  })

  // A bare unknown name could collide with a real OpenCode tool that OpenCode would try to run or permission-check
  // itself, so unknown tools keep the acp_ prefix and OpenCode never executes them.
  test.each([
    { agy: "do_something_weird", card: "acp_do_something_weird" },
    { agy: "ask_question", card: "acp_ask_question" },
    { agy: "delete", card: "acp_delete" },
    { agy: "", card: "acp_" },
  ])("unknown '$agy' stays $card", ({ agy, card }) => {
    expect(mapNativeToolName(agy)).toBe(card)
  })

  // An unknown name with a known kind gets that kind's card; `search` stays generic (code or web search).
  test.each([
    { agy: "run_it", kind: "execute", card: "bash" },
    { agy: "peek", kind: "read", card: "read" },
    { agy: "patch_it", kind: "edit", card: "edit" },
    { agy: "get_page", kind: "fetch", card: "webfetch" },
    { agy: "find_it", kind: "search", card: "acp_find_it" },
    { agy: "odd", kind: "think", card: "acp_odd" },
    { agy: "odd", kind: "", card: "acp_odd" },
  ])("unknown '$agy' of kind '$kind' shows as $card", ({ agy, kind, card }) => {
    expect(mapNativeToolName(agy, kind)).toBe(card)
  })

  test("a known name wins over its kind", () => {
    expect(mapNativeToolName("grep", "execute")).toBe("grep")
  })
})
