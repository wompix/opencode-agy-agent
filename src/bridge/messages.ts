// What the plugin itself says to the person: notices, refusals and status texts, plus the one-message streams that
// carry some of them. Never: says anything on agy's behalf; these are always the plugin's own words.
import { APICallError, type LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { ACP_AUTH_REQUIRED, AcpRpcError } from "../acp/process.js"
import type { AccessBlock } from "./access.js"
import { createImmediateTextStream } from "./stream.js"

/** Why a turn ended early, as the stream error says it. */
export const TURN_END_MESSAGES = {
  interrupted: "Interrupted by user",
  failed: "Session execution failed",
} as const

export const toolPermissionNotice = (value: string): string =>
  `Note: agy's Tool Permission is \`${value}\`, so Antigravity may change files or run commands without asking ` +
  "OpenCode. To have OpenCode's permissions decide everything, run `agy`, open `/config` and set Tool Permission to " +
  "`strict`."

/** OpenCode woke the session for finished background work: agy gets the result with the person's next message. */
export const BACKGROUND_RESULT_HELD =
  "Background work Antigravity started has finished. Antigravity will see its result with your next message."

/** A message the person sent while agy worked, which could not be confirmed as theirs and so was not sent (R10). */
export const STEER_UNCONFIRMED_NOTE =
  "A message you sent while Antigravity was working could not be confirmed as yours, so it was not sent to " +
  "Antigravity. Send it again once this turn ends."

/** Why agy ended a turn early, for the stop reasons that are not a normal end. */
export const STOP_REASON_NOTES: Readonly<Record<string, string>> = {
  max_tokens: "Antigravity stopped at its output limit. Send a message to continue.",
  max_turn_requests:
    "Antigravity stopped after the most model requests it makes in one turn. Send a message to continue.",
  refusal: "Antigravity declined to continue with this request.",
}

export const UNASKED_ACTION_NOTICE =
  "Note: Antigravity ran a command or changed a file without asking OpenCode, because agy's own Tool Permission " +
  "setting allowed it. To have OpenCode's permissions decide everything, run `agy`, open `/config` and set Tool " +
  "Permission to `strict`."

export function pluginDisposedStream(): ReadableStream<LanguageModelV3StreamPart> {
  return createImmediateTextStream(
    "agy plugin was disabled or reloaded. Send a new message to continue.",
    "plugin_disposed",
  )
}

/** Shown when agy reports a refusal: the turn stops and the block is tripped. */
export const ACCESS_DENIED_MESSAGE =
  "Antigravity refused this account (access denied), so requests are now paused to protect it. Nothing is retried " +
  "automatically. Check your sign-in with `agy acp --login`; your next message will ask whether to try again."

/** Shown for a message sent while the block is active and the person chose not to try again. */
export function accessBlockedMessage(block: AccessBlock): string {
  return (
    `Antigravity is refusing this account, so requests are paused to protect it: ${block.reason}\n\n` +
    "Nothing is retried automatically. Check your sign-in with `agy acp --login`, then send a message and choose " +
    '"Try again" when asked.'
  )
}

export function accessBlockedStream(block: AccessBlock): ReadableStream<LanguageModelV3StreamPart> {
  return errorStream(antigravityError(403, accessBlockedMessage(block)))
}

/**
 * A refusal from Antigravity as OpenCode's own provider error, classified by its status: 401 and 403 as
 * `provider.auth`, 402 as `provider.quota`. OpenCode never retries either class on its own, and the plugin's retry
 * hook vetoes every retry besides (R8). agy reports these only as text (docs/FACTS.md F16); the status is the
 * bridge's reading of that text. The message, the plugin's explanation, is what OpenCode shows.
 */
export function antigravityError(status: 401 | 402 | 403, message: string): APICallError {
  return new APICallError({
    message,
    url: AGY_URL,
    requestBodyValues: undefined,
    statusCode: status,
    responseHeaders: NO_RETRY,
    isRetryable: false,
  })
}

/**
 * Any other agy failure (a crash, a closed pipe, an error agy answered with) as a provider error OpenCode does not act
 * on by itself (docs/FACTS.md F18). HTTP 502, so OpenCode does not read its text as a context overflow, which it would
 * compact and then re-run the step for, nor as a content-policy refusal; and `x-should-retry: false`, which OpenCode's
 * own classification honours, so it is not retried even before the plugin's retry veto (R8). Errors the bridge already
 * classified pass through.
 */
export function agyFailure(err: unknown): APICallError {
  if (APICallError.isInstance(err)) return err
  return new APICallError({
    message: err instanceof Error ? err.message : String(err),
    url: AGY_URL,
    requestBodyValues: undefined,
    statusCode: 502,
    responseHeaders: NO_RETRY,
    isRetryable: false,
    cause: err,
  })
}

/** Where the failures come from, as OpenCode records it: the local `agy acp` process, never a Google endpoint (R2). */
const AGY_URL = "acp://antigravity"

/** OpenCode's own "do not retry" signal for an HTTP error (`AIError.retryHint`). */
const NO_RETRY = { "x-should-retry": "false" }

/** A reply that is only an error: OpenCode fails the step with it. */
export function errorStream(error: unknown): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "error", error })
      controller.close()
    },
  })
}

/** OpenCode could not be asked who sent the message (R10 fails closed): nothing was sent. */
/** OpenCode's request did not say which conversation it belongs to, so nothing could be checked or sent. */
export const NO_CONVERSATION =
  "Nothing was sent to Antigravity: OpenCode's request did not say which conversation it belongs to. Send it again; " +
  "if this keeps happening, report it with your OpenCode version."

export const NOT_CONFIRMED =
  "Nothing was sent to Antigravity: OpenCode could not confirm that you sent this message (its conversation could not be read). Send it again."

/** The stored access block could not be read, so the account may be paused: nothing was sent. */
export const BLOCK_STATE_UNREADABLE =
  "Nothing was sent to Antigravity: OpenCode's plugin storage could not be read to check whether your account is paused. Send the message again."

export const SIGNED_OUT_MESSAGE = "Antigravity is not signed in. Run `agy` once, or `agy acp --login`, then try again."

/**
 * Whether agy refused because no account is signed in: ACP's `auth_required` error code, or agy's wording
 * (`Authentication required`) when no code says so.
 */
export function isSignedOutError(err: unknown): boolean {
  if (err instanceof AcpRpcError && err.code === ACP_AUTH_REQUIRED) return true
  const message = err instanceof Error ? err.message : String(err)
  return /authentication required|not (signed|logged) in/i.test(message)
}
