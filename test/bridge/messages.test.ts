import { describe, expect, test } from "bun:test"
import type { APICallError } from "@ai-sdk/provider"
import { RequestExecutor } from "@opencode/ai/internal"
import { AcpRpcError } from "../../src/acp/process.js"
import { agyFailure, antigravityError, isSignedOutError } from "../../src/bridge/messages.js"

describe("recognizing a signed-out agy", () => {
  test.each([
    {
      name: "ACP's auth_required code (-32000), whatever the message says",
      error: new AcpRpcError("Please log in first", -32000),
      signedOut: true,
    },
    { name: "agy's wording, when no code says so", error: new Error("Authentication required"), signedOut: true },
    { name: "agy's wording, under another code", error: new AcpRpcError("not signed in", -32603), signedOut: true },
    { name: "an internal error is not it", error: new AcpRpcError("Internal error", -32603), signedOut: false },
    { name: "a dropped connection is not it", error: new Error("socket hang up"), signedOut: false },
  ])("$name -> signed out: $signedOut", ({ error, signedOut }) => {
    expect(isSignedOutError(error)).toBe(signedOut)
  })
})

describe("how OpenCode itself classifies the errors the bridge reports", () => {
  /** What OpenCode core does with an `APICallError` from a provider (core/src/aisdk.ts, `apiCallError`). */
  const classify = (err: APICallError) =>
    RequestExecutor.httpFailure({
      message: err.message,
      url: err.url,
      status: err.statusCode,
      data: err.data,
      responseHeaders: err.responseHeaders,
      responseBody: err.responseBody,
      cause: err,
    })
  const overflowish = "prompt is too long: 1200000 tokens > 1048576 maximum context length"

  test("control: an unwrapped overflow-sounding failure would make OpenCode compact and re-run the step", () => {
    expect(RequestExecutor.httpFailure({ message: overflowish }).details.kind).toBe("context-overflow")
  })

  test.each([
    { name: "an overflow-sounding failure", message: overflowish },
    { name: "an agy crash", message: "agy acp exited unexpectedly (code=1)" },
    { name: "a dropped connection", message: "socket hang up" },
  ])("$name is never retried and never read as a context overflow", ({ message }) => {
    const classified = classify(agyFailure(new Error(message)))
    expect(classified.isRetryable).toBe(false)
    expect(classified.details.kind).not.toBe("context-overflow")
    expect(classified.message).toBe(message)
  })

  test.each([
    { status: 401, tag: "Authentication" },
    { status: 403, tag: "Authentication" },
    { status: 402, tag: "QuotaExceeded" },
  ])("a refusal with status $status is OpenCode's $tag, never retried", ({ status, tag }) => {
    const classified = classify(antigravityError(status, "explanation"))
    expect(classified.reason._tag).toBe(tag)
    expect(classified.isRetryable).toBe(false)
  })

  test("an error the bridge already classified passes through unchanged", () => {
    const refusal = antigravityError(403, "paused")
    expect(agyFailure(refusal)).toBe(refusal)
  })
})
