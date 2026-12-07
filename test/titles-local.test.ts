import { describe, expect, test } from "bun:test"
import { summarizeTitleFromMessages } from "../src/index.js"

const user = (...parts: unknown[]) => ({ role: "user", content: parts })

describe("the title answered locally from the first message", () => {
  test("a long message is cut by character: an emoji is never split", () => {
    const title = summarizeTitleFromMessages([user({ type: "text", text: "😀".repeat(70) })])!
    expect(title).toBe(`${"😀".repeat(57)}...`)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(title)).toBe(false) // no half of an emoji left over
  })

  test("a first message with only an image still gets a title here, never from an Antigravity model", () => {
    expect(summarizeTitleFromMessages([user({ type: "file", mediaType: "image/png", data: "x" })])).toBe("Attachment")
  })
})
