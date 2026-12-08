import { describe, expect, test } from "bun:test"
import { answerTitleRequest, summarizeTitleFromMessages, type TitleRequest, unwrapTitleRequest } from "../src/index.js"
import { ACP_PROVIDER_ID } from "../src/prompt/history.js"

const user = (...parts: unknown[]) => ({ role: "user", content: parts })

/** The first-title request exactly as OpenCode 2.4.5 frames it (packages/core/src/session/title.ts, messagePrompt). */
const framed = (text: string) =>
  user({
    type: "text",
    text: `Here is the first message of the conversation:\n\n<message>\n${text}\n</message>\n\nReply with only the title.`,
  })

describe("the title answered locally from the first message", () => {
  test("OpenCode's framing is removed: the title is the person's words, not the request around them", () => {
    expect(summarizeTitleFromMessages([framed("Fix the login\nbug in auth.ts")])).toBe("Fix the login bug in auth.ts")
  })

  test("a message that itself mentions the frame keeps everything the person wrote", () => {
    expect(unwrapTitleRequest("<message>\nexplain </message> tags\n</message>")).toBe("\nexplain </message> tags\n")
  })

  test("a rename request keeps only the original request", () => {
    const text =
      "Here is the conversation so far:\n\n<conversation>\nOriginal request:\nAdd dark mode\n\nRecent conversation:\nUser: and tests\n</conversation>\n\nCurrent title: Dark mode\nReply with only a different title."
    expect(summarizeTitleFromMessages([user({ type: "text", text })])).toBe("Add dark mode")
  })

  test("text without OpenCode's frame is used as is", () => {
    expect(summarizeTitleFromMessages([user({ type: "text", text: "plain words" })])).toBe("plain words")
  })

  test("a long message is cut by character: an emoji is never split", () => {
    const title = summarizeTitleFromMessages([framed("😀".repeat(70))])!
    expect(title).toBe(`${"😀".repeat(57)}...`)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(title)).toBe(false) // no half of an emoji left over
  })

  test("a first message with only an image still gets a title here, never from an Antigravity model", () => {
    // OpenCode frames only the text, so an attachment-only first message arrives as an empty frame.
    expect(summarizeTitleFromMessages([framed("")])).toBe("Attachment")
    expect(summarizeTitleFromMessages([user({ type: "file", mediaType: "image/png", data: "x" })])).toBe("Attachment")
  })
})

describe("OpenCode's title request (the title hook)", () => {
  const request = (titleProvider: string): TitleRequest => ({
    sessionID: "ses_1",
    model: { providerID: titleProvider },
    messages: [framed("Why do onions make you cry?")],
  })
  const sources = (conversation: string | undefined, agyTitle: string | undefined) => {
    const waits: string[] = []
    return {
      waits,
      conversationProvider: async () => conversation,
      waitForAgyTitle: async (sessionID: string) => {
        waits.push(sessionID)
        return agyTitle
      },
    }
  }

  test("a conversation on agy takes agy's own title, and a separate title model is never asked", async () => {
    const input = request("deepseek")
    await answerTitleRequest(input, sources(ACP_PROVIDER_ID, "Why Onions Make You Cry"))
    expect(input.result).toBe("Why Onions Make You Cry")
  })

  test("without agy's title, a separate title model runs as configured", async () => {
    const input = request("deepseek")
    await answerTitleRequest(input, sources(ACP_PROVIDER_ID, undefined))
    expect(input.result).toBeUndefined()
  })

  test("without agy's title, an Antigravity title model gets a local title: never an agy turn (R6)", async () => {
    const input = request(ACP_PROVIDER_ID)
    await answerTitleRequest(input, sources(ACP_PROVIDER_ID, undefined))
    expect(input.result).toBe("Why do onions make you cry?")
  })

  test("a conversation on another provider never waits for agy, and its title model is left alone", async () => {
    const input = request("deepseek")
    const from = sources("openrouter", "unused")
    await answerTitleRequest(input, from)
    expect(input.result).toBeUndefined()
    expect(from.waits).toEqual([])
  })

  test("an Antigravity title model for another provider's conversation answers locally at once", async () => {
    const input = request(ACP_PROVIDER_ID)
    const from = sources("openrouter", "unused")
    await answerTitleRequest(input, from)
    expect(input.result).toBe("Why do onions make you cry?")
    expect(from.waits).toEqual([])
  })

  test("a conversation without its own model counts as agy's when its title model is an Antigravity model", async () => {
    const input = request(ACP_PROVIDER_ID)
    await answerTitleRequest(input, sources(undefined, "From agy"))
    expect(input.result).toBe("From agy")
    const other = request("deepseek")
    const from = sources(undefined, "unused")
    await answerTitleRequest(other, from)
    expect(other.result).toBeUndefined()
    expect(from.waits).toEqual([])
  })

  test("a title another plugin already set is kept", async () => {
    const input = { ...request(ACP_PROVIDER_ID), result: "Set elsewhere" }
    const from = sources(ACP_PROVIDER_ID, "unused")
    await answerTitleRequest(input, from)
    expect(input.result).toBe("Set elsewhere")
    expect(from.waits).toEqual([])
  })
})
