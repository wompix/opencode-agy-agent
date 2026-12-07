import { describe, expect, test } from "bun:test"
import { extractToolContentText } from "../../src/bridge/tools.js"

// The result shapes agy 1.5.25 really sends.
describe("the text a tool update reports as its result", () => {
  test.each<{ name: string; update: object; expected: unknown }>([
    {
      name: "a shell output object becomes its text",
      update: { rawOutput: { output: "a\nb", exit_code: 0 } },
      expected: "a\nb",
    },
    {
      name: "a non-zero exit code stays visible",
      update: { rawOutput: { output: "boom", exit_code: 2 } },
      expected: "boom\n[exit code: 2]",
    },
    {
      name: "a finished edit with an empty rawOutput reports the edited file",
      update: { rawOutput: {}, content: [{ type: "diff", path: "/w/a.ts", oldText: "x", newText: "y" }] },
      expected: "Edited /w/a.ts",
    },
    {
      name: "a diff with no old text reports a created file",
      update: { rawOutput: {}, content: [{ type: "diff", path: "/w/b.ts", newText: "y" }] },
      expected: "Created /w/b.ts",
    },
    { name: "string output is unchanged", update: { rawOutput: "plain" }, expected: "plain" },
    {
      name: "nested text content is unchanged",
      update: { content: [{ type: "content", content: { type: "text", text: "hi" } }] },
      expected: "hi",
    },
    {
      name: "an object with no known output is passed through",
      update: { rawOutput: { other: 1 } },
      expected: { other: 1 },
    },
  ])("$name", ({ update, expected }) => {
    expect(extractToolContentText(update as any)).toEqual(expected)
  })
})
