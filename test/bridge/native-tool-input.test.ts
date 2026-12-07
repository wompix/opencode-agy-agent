import { describe, expect, test } from "bun:test"
import { normalizeNativeToolInput } from "../../src/bridge/tools.js"

type Context = Parameters<typeof normalizeNativeToolInput>[2]

describe("OpenCode field names added to an agy tool's input", () => {
  test.each<{ name: string; tool: string; input: Record<string, unknown>; context: Context; expected: object }>([
    {
      name: "bash gets command, workdir and description beside agy's own fields",
      tool: "bash",
      input: { CommandLine: "ls -la", Cwd: "/w", toolSummary: "list" },
      context: { title: "ls" },
      expected: { CommandLine: "ls -la", command: "ls -la", workdir: "/w", description: "list" },
    },
    {
      name: "bash takes the title as the command only when no command is given",
      tool: "bash",
      input: {},
      context: { title: "git status" },
      expected: { command: "git status" },
    },
    {
      name: "bash keeps a command it was given over the title",
      tool: "bash",
      input: { command: "pwd" },
      context: { title: "x" },
      expected: { command: "pwd" },
    },
    {
      name: "an OpenCode-style field is never overwritten by agy's",
      tool: "bash",
      input: { command: "pwd", CommandLine: "ls" },
      context: { title: "x" },
      expected: { command: "pwd", CommandLine: "ls" },
    },
    {
      name: "read gets path, offset and limit from a line range",
      tool: "read",
      input: { AbsolutePath: "/a.ts", StartLine: 10, EndLine: 19 },
      context: {},
      expected: { path: "/a.ts", offset: 10, limit: 10 },
    },
    {
      name: "read falls back to the call's location for its path",
      tool: "read",
      input: {},
      context: { locations: [{ path: "/b.ts" }] },
      expected: { path: "/b.ts" },
    },
    {
      name: "edit gets path, oldString and newString",
      tool: "edit",
      input: { TargetFile: "/c.ts", TargetContent: "a", ReplacementContent: "b" },
      context: {},
      expected: { path: "/c.ts", oldString: "a", newString: "b" },
    },
    {
      name: "write gets path and content",
      tool: "write",
      input: { TargetFile: "/d.ts", CodeContent: "x" },
      context: {},
      expected: { path: "/d.ts", content: "x" },
    },
    {
      name: "grep gets pattern and path",
      tool: "grep",
      input: { Query: "foo", SearchPath: "/src" },
      context: {},
      expected: { pattern: "foo", path: "/src" },
    },
    {
      name: "glob gets pattern and path",
      tool: "glob",
      input: { Pattern: "*.ts", SearchDirectory: "/src" },
      context: {},
      expected: { pattern: "*.ts", path: "/src" },
    },
    {
      name: "a multi-replace edit takes old and new text from its first chunk and keeps all chunks",
      tool: "edit",
      input: {
        TargetFile: "/a.ts",
        ReplacementChunks: [
          { TargetContent: "x", ReplacementContent: "y" },
          { TargetContent: "p", ReplacementContent: "q" },
        ],
      },
      context: {},
      expected: {
        path: "/a.ts",
        oldString: "x",
        newString: "y",
        ReplacementChunks: [
          { TargetContent: "x", ReplacementContent: "y" },
          { TargetContent: "p", ReplacementContent: "q" },
        ],
      },
    },
    {
      // The exact input shape agy 1.5.25 (Gemini) sent for a two-change edit in a live ACP run.
      name: "edit_file's Edits list gives the card its path and first old/new text, and stays whole",
      tool: "edit",
      input: {
        Edits: [
          { Replacement: "LINE 2", Target: "line two" },
          { Replacement: "LINE 7", Target: "line seven" },
        ],
        Path: "/w/f.txt",
      },
      context: { locations: [{ path: "/w/f.txt" }] },
      expected: {
        path: "/w/f.txt",
        oldString: "line two",
        newString: "LINE 2",
        Edits: [
          { Replacement: "LINE 2", Target: "line two" },
          { Replacement: "LINE 7", Target: "line seven" },
        ],
      },
    },
  ])("$name", ({ tool, input, context, expected }) => {
    expect(normalizeNativeToolInput(tool, input, context)).toMatchObject(expected)
  })
})

describe("how agy's field names are matched", () => {
  test.each<{ name: string; tool: string; input: Record<string, unknown>; expected: object }>([
    {
      name: "ignoring case",
      tool: "bash",
      input: { commandLine: "ls", CWD: "/w" },
      expected: { command: "ls", workdir: "/w" },
    },
    { name: "ignoring underscores", tool: "bash", input: { command_line: "pwd" }, expected: { command: "pwd" } },
    {
      name: "an existing OpenCode field wins",
      tool: "read",
      input: { path: "/mine", Path: "/agy" },
      expected: { path: "/mine" },
    },
    {
      name: "the exact agy key wins over a case variant",
      tool: "read",
      input: { Path: "/exact", PATH: "/variant" },
      expected: { path: "/exact" },
    },
  ])("$name", ({ tool, input, expected }) => {
    expect(normalizeNativeToolInput(tool, input, {})).toMatchObject(expected)
  })
})

describe("an input with nothing to add", () => {
  test("is returned as the same object", () => {
    const input = { command: "ls" }
    expect(normalizeNativeToolInput("bash", input, {})).toBe(input)
  })

  test("an unmapped tool's input is left as it was", () => {
    expect(normalizeNativeToolInput("acp_other", { x: 1 }, {})).toEqual({ x: 1 })
  })
})
