import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { userWithAttachments } from "../helpers/conversation.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

describe("images reach agy only when it says it accepts them (ACP promptCapabilities.image)", () => {
  /** The blocks agy was sent for a message with a picture in it, by an agy that does or does not accept images. */
  async function blocksSentTo(acceptsImages: boolean) {
    const proc = fakeAcpProcess()
    proc.acceptsImages = acceptsImages
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", { createProc: () => proc })
    await runTurn(bridge, "gemini-4-neon", `img-${acceptsImages}`, [
      userWithAttachments([
        { type: "text", text: "what is this?" },
        { type: "file", data: Buffer.alloc(36, 7).toString("base64"), mediaType: "image/png" },
      ]),
    ])
    await bridge.disposeAll()
    return proc._state.prompts[0] as any[]
  }

  test("an agy that accepts images gets the image", async () => {
    expect((await blocksSentTo(true)).map((b) => b.type)).toEqual(["text", "image"])
  })

  test("an agy that does not gets a line saying an image was left out", async () => {
    expect(await blocksSentTo(false)).toMatchObject([
      { type: "text", text: "what is this?" },
      { type: "text", text: expect.stringContaining("image/png") },
    ])
  })
})
