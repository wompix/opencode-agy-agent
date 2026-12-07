import { describe, expect, test } from "bun:test"
import {
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  hasUnseenNonAcpAssistantHistory,
  isRestartResume,
  LOCAL_COMPACTION_HEADER,
  localCompactionSummary,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  TEXT_ONLY_HANDOFF_HEADER,
} from "../../src/prompt/history.js"
import {
  agyTurn,
  compacted,
  foreignTurn,
  localNotice,
  toolResult,
  userText,
  userWithAttachments,
} from "../helpers/conversation.js"

const placeholder = (filename: string, mediaType = "image/png") => `[Attached file: ${filename} (${mediaType})]`

/** An agy reply whose last part is one of the plugin's own notices. */
const agyReplyWithNotice = agyTurn({
  metadata: null,
  tools: [
    { type: "text", text: "I changed config.ts.", providerOptions: { antigravity: { acp: true } } },
    localNotice("Note: Antigravity ran a command without asking"),
  ],
})

describe("the thin prompt sends only the latest human prompt", () => {
  test("a conversation that moved between models is not replayed", () => {
    const blocks = buildThinAcpPromptBlocks([
      userText("Secret codeword is ALPHA_9"),
      foreignTurn("Noted codeword ALPHA_9."),
      userText("Now switch to Antigravity and repeat it"),
    ] as any)
    expect(blocks).toEqual([{ type: "text", text: "Now switch to Antigravity and repeat it" }])
  })

  test("agy's own earlier turns are not replayed either", () => {
    const blocks = buildThinAcpPromptBlocks([
      userText("First ACP prompt"),
      agyTurn({ text: "ACP already knows this" }),
      userText("Back to ACP now"),
    ] as any)
    expect(blocks).toEqual([{ type: "text", text: "Back to ACP now" }])
  })
})

describe("which attachments reach agy as images", () => {
  const rawB64 = Buffer.from("x".repeat(48)).toString("base64")
  const paddedB64 = Buffer.from("y".repeat(47)).toString("base64")
  const jpegB64 = `/9j/${"A".repeat(28)}`

  test("the fixtures are the shapes they claim to be", () => {
    expect({ rawAligned: rawB64.length % 4 === 0, padded: paddedB64.includes("="), jpeg: jpegB64.length }).toEqual({
      rawAligned: true,
      padded: true,
      jpeg: 32,
    })
  })

  test.each([
    { name: "a data URI", data: `data:image/png;base64,${rawB64}`, image: rawB64 },
    { name: "raw inline base64", data: rawB64, image: rawB64 },
    { name: "padded inline base64", data: paddedB64, image: paddedB64 },
    { name: "JPEG base64, which starts with /9j/", data: jpegB64, image: jpegB64 },
    { name: "a short base64 string", data: Buffer.from("imgbytes").toString("base64") },
    { name: "an https URL", data: "https://example.com/i.png" },
    { name: "an http URL", data: "http://example.com/i.png" },
    { name: "a file: URL", data: "file:///tmp/x.png" },
    { name: "an absolute path", data: "/tmp/foo.png" },
    { name: "a path under the home directory", data: "/Users/a/b.png" },
    { name: "a workspace path", data: "/workspace/assets/screenshots/abcdef" },
    { name: "a relative path", data: "./img.png" },
    { name: "a data URI whose payload is not base64", data: "data:image/png;base64,not base64!" },
    { name: "plain text", data: "hello", mediaType: "text/plain" },
  ] as Array<{ name: string; data: string; image?: string; mediaType?: string }>)(
    "$name",
    ({ data, image, mediaType = "image/png" }) => {
      const blocks = buildThinAcpPromptBlocks([
        userWithAttachments([
          { type: "text", text: "look" },
          { type: "file", data, mediaType, filename: "f.bin" },
        ]),
      ] as any)
      const kept: any =
        image === undefined
          ? { type: "text", text: placeholder("f.bin", mediaType) }
          : { type: "image", data: image, mimeType: mediaType }
      expect(blocks).toEqual([{ type: "text", text: "look" }, kept])
      // A rejected attachment is named, never replayed.
      if (image === undefined) expect(JSON.stringify(blocks)).not.toContain(data)
    },
  )

  test("several attachments keep their order, each judged on its own", () => {
    const blocks = buildThinAcpPromptBlocks([
      userWithAttachments([
        { type: "text", text: "look" },
        { type: "file", data: rawB64, mediaType: "image/png", filename: "a.png" },
        { type: "file", data: "/tmp/i.png", mediaType: "image/png", filename: "b.png" },
        { type: "file", data: jpegB64, mediaType: "image/png", filename: "c.jpg" },
      ]),
    ] as any)
    expect(blocks.map((b: any) => [b.type, b.type === "image" ? b.data : b.text])).toEqual([
      ["text", "look"],
      ["image", rawB64],
      ["text", placeholder("b.png")],
      ["image", jpegB64],
    ])
  })
})

describe("the plain-text handoff of earlier history", () => {
  test("keeps what was said, drops tool and reasoning internals, and ends on the live prompt", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        userText("first question"),
        agyTurn({
          text: "foreign answer with tool work",
          metadata: null,
          tools: [
            { type: "tool-call", toolName: "bash", input: "{}" },
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "bash",
              output: { type: "text", value: "secret-output" },
            },
          ],
        }),
        agyTurn({ reasoning: "should never leak", metadata: null }),
        compacted("previous summary"),
        userText("second question"),
        foreignTurn("second foreign reply"),
        userText("continue in ACP now"),
      ] as any,
      { maxChars: 16_000 },
    )
    expect(blocks).toEqual([
      {
        type: "text",
        text:
          `${TEXT_ONLY_HANDOFF_HEADER}\n` +
          "[Historical user]: first question\n\n" +
          "[Historical assistant]: foreign answer with tool work\n\n" +
          "[Historical user]: second question\n\n" +
          "[Historical assistant]: second foreign reply\n",
      },
      { type: "text", text: "continue in ACP now" },
    ])
  })

  test.each([
    {
      name: "oversized history keeps the newest turns within 16k",
      maxChars: 16_000,
      middle: "x".repeat(20_000),
      prompt: "continue in ACP now",
      expected: {
        handoff: true,
        startsWithHeader: true,
        truncated: true,
        withinBudget: true,
        last: "continue in ACP now",
      },
    },
    {
      name: "the live prompt is exempt from the cap and stays intact",
      maxChars: 500,
      middle: "y".repeat(400),
      prompt: "z".repeat(1000),
      expected: { handoff: true, startsWithHeader: true, truncated: false, withinBudget: true, last: "z".repeat(1000) },
    },
    {
      name: "one oversized line is cut with a marker and still fits",
      maxChars: 300,
      middle: "q".repeat(2000),
      prompt: "go",
      expected: { handoff: true, startsWithHeader: true, truncated: true, withinBudget: true, last: "go" },
    },
    {
      name: "a degenerate budget leaves just the live prompt",
      maxChars: 10,
      middle: "q".repeat(2000),
      prompt: "go",
      expected: { handoff: false, startsWithHeader: false, truncated: false, withinBudget: true, last: "go" },
    },
  ])("$name", ({ maxChars, middle, prompt, expected }) => {
    const blocks: any[] = buildTextOnlyHandoffPromptBlocks(
      [userText("old question"), foreignTurn(middle), userText(prompt)] as any,
      { maxChars },
    )
    const head: string = blocks.length > 1 ? blocks[0].text : ""
    expect({
      handoff: blocks.length > 1,
      startsWithHeader: head.startsWith(TEXT_ONLY_HANDOFF_HEADER),
      truncated: head.includes("\n... [truncated]"),
      withinBudget: head.length <= maxChars,
      last: blocks.at(-1).text,
    }).toEqual(expected)
  })

  test("skips the plugin's own local notices", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks([
      userText("first q"),
      agyTurn({ metadata: null, tools: [localNotice("Antigravity requests are paused")] }),
      foreignTurn("real foreign answer"),
      userText("continue in ACP"),
    ] as any)
    expect(blocks).toEqual([
      {
        type: "text",
        text: `${TEXT_ONLY_HANDOFF_HEADER}\n[Historical user]: first q\n\n[Historical assistant]: real foreign answer\n`,
      },
      { type: "text", text: "continue in ACP" },
    ])
  })

  test("keeps an agy reply that ends with a notice, without the notice", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks([
      userText("edit config"),
      agyReplyWithNotice,
      foreignTurn("other model reply"),
      userText("continue"),
    ] as any)
    expect(blocks[0]).toMatchObject({
      text: expect.stringMatching(/\[Historical assistant\]: I changed config\.ts\.(?![\s\S]*without asking)/),
    })
  })
})

describe("recognizing a model switch", () => {
  test.each([
    {
      name: "ACP to ACP is no handoff",
      history: [userText("First ACP prompt"), agyTurn({ text: "ACP reply" }), userText("follow-up in ACP")],
      unseen: false,
    },
    {
      name: "another model's reply before the prompt is a handoff",
      history: [userText("hello"), foreignTurn("foreign reply"), userText("continue in ACP")],
      unseen: true,
    },
    {
      name: "ACP, another model, then ACP again is a handoff",
      history: [
        userText("First ACP prompt"),
        agyTurn({ text: "ACP reply" }),
        userText("ask Muse Spark"),
        foreignTurn("spark reply"),
        userText("back to ACP"),
      ],
      unseen: true,
    },
    {
      name: "a lone local status notice is neither a foreign reply nor an ACP checkpoint",
      history: [
        userText("hello"),
        agyTurn({ metadata: null, tools: [localNotice("Antigravity requests are paused")] }),
        userText("now?"),
      ],
      unseen: false,
    },
    {
      name: "an agy reply that ends with a notice still counts as agy's turn",
      history: [userText("edit config"), agyReplyWithNotice, userText("continue")],
      unseen: false,
    },
  ])("$name", ({ history, unseen }) => {
    expect(hasUnseenNonAcpAssistantHistory(history as any)).toBe(unseen)
  })

  test("a restart notice after a halted turn is a restart resume", () => {
    expect(
      isRestartResume([
        foreignTurn("agy halted immediately after 1st upstream error"),
        userText("The server restarted while you were working. Continue."),
      ] as any),
    ).toBe(true)
  })
})

describe("sanitizing parts for the model that will read them", () => {
  test("an ACP tool call becomes a text line for a non-ACP model", () => {
    const messages = [
      agyTurn({
        metadata: null,
        tools: [
          {
            type: "tool-call",
            name: "acp_bash",
            input: { command: "ls" },
            providerExecuted: true,
            providerMetadata: { antigravity: { acp: true } },
          },
        ],
      }),
    ]
    sanitizeForNonAcpModel(messages)
    expect(messages[0].content).toEqual([
      { type: "text", text: '[Antigravity tool call `acp_bash`: {"command":"ls"}]' },
    ])
  })

  test("a compaction with an effort part becomes one text part for an ACP model", () => {
    const messages: any[] = [compacted("Summary")]
    messages[0].content.push({ type: "effort", value: "high" })
    sanitizeForAcpModel(messages)
    expect(messages[0].content).toEqual([{ type: "text", text: "[Prior conversation summary]\nSummary" }])
  })
})

describe("the local compaction summary", () => {
  test("keeps the newest exchanges as plain text and never calls a model", () => {
    const summary = localCompactionSummary([
      { role: "system", content: "ignored" },
      userText("first question"),
      agyTurn({ text: "first answer", metadata: null, tools: [{ type: "tool-call", toolName: "x" }] }),
      compacted("older summary"),
      userText("second question"),
      toolResult("ignored", ""),
    ])
    expect(summary).toBe(
      `${LOCAL_COMPACTION_HEADER}\n\nUser: first question\n\nAssistant: first answer\n\nUser: second question`,
    )
  })

  test("drops the oldest lines first to stay within the budget", () => {
    const summary = localCompactionSummary(
      Array.from({ length: 50 }, (_, i) => userText(`message ${i} ${"x".repeat(80)}`)),
      2_000,
    )
    expect({
      within: summary.length <= 2_000,
      newest: summary.includes("message 49"),
      oldest: summary.includes("message 0 "),
    }).toEqual({ within: true, newest: true, oldest: false })
  })

  test("an empty conversation still yields the header", () => {
    expect(localCompactionSummary([])).toBe(LOCAL_COMPACTION_HEADER)
  })

  test("keeps an agy reply that ends with a notice, without the notice", () => {
    const summary = localCompactionSummary([userText("edit config"), agyReplyWithNotice])
    expect(summary).toBe(`${LOCAL_COMPACTION_HEADER}\n\nUser: edit config\n\nAssistant: I changed config.ts.`)
  })
})

describe("the local compaction summary holds only the conversation", () => {
  test("OpenCode's own user-role messages are left out when the stored conversation says who wrote what", () => {
    const { localCompactionSummary } = require("../../src/prompt/history.js")
    const messages = [
      { role: "user", content: [{ type: "text", text: "Instructions from AGENTS.md: be terse" }] },
      { role: "user", content: [{ type: "text", text: "rename the function" }] },
      { role: "assistant", content: [{ type: "text", text: "Renamed it." }] },
    ]
    const summary = localCompactionSummary(messages, undefined, (text: string) => text === "rename the function")
    expect(summary).toContain("User: rename the function")
    expect(summary).toContain("Assistant: Renamed it.")
    expect(summary).not.toContain("AGENTS.md")
  })
})
