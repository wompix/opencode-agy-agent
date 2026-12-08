# Terms of Service and account safety

The plugin only talks to the unmodified, locally installed `agy` over ACP. It never reads or sends OAuth tokens, never
calls Google endpoints itself, never patches or bypasses `agy`, and identifies itself honestly as
`opencode-agy-agent`.

- Antigravity Terms: https://antigravity.google/terms
- FAQ, "Can I use third-party software (such as Claude Code, OpenClaw, or OpenCode)": https://antigravity.google/docs/faq

Google's written terms (section 6 and the FAQ) allow running the unmodified harness through its supported interfaces,
including "wrapping it with a third-party user interface (for example via Agent Client Protocol)". They prohibit using
OAuth tokens in third-party software, modifying or bypassing the runtime, using the harness "as a raw model proxy for
an external agent loop or inference backend", and pooling or reselling entitlements.

> **Known caveat.** On `google-antigravity/antigravity-cli` issue #1493 (12 Nov 2026) a Google maintainer wrote that, on
> consumer sign-in, using `agy acp` "as a backend worker inside a third-party coding agent" is not permitted, while a
> human-driven interactive ACP client is. That reading is stricter than the written terms and was not clarified
> further. This plugin follows the written terms and is built to stay on the "a person is driving" side, but no code
> can make a ban impossible: every request runs on your real account and Google decides what it enforces. If you want
> no doubt at all, use the `gemini-api-key` or `agent-platform` [sign-in methods](./sign-in.md).

## Your responsibility

This plugin is an independent project. It is not made, endorsed or supported by Google, and "Antigravity" and `agy`
belong to Google. We built it to stay within Google's written terms, and the safeguards below exist for that reason. We
cannot promise that Google will agree, now or after its terms or enforcement change.

You are responsible for how you use it: for the Google account you sign in with, for following Google's current terms,
and for what you run through your own `agy`. Read the terms linked above yourself rather than relying on this summary,
which may be out of date. The plugin is provided as is, without warranty, and its authors are not liable for any
account restriction or loss; see sections 7 and 8 of the [Apache License 2.0](../../LICENSE).

## What the plugin does to keep your account safe

- **Only prompts a person sends reach `agy`.** Scheduled or event automations, event watches, OpenCode's programmatic
  `generate` requests, subagent sessions, and messages OpenCode adds on its own (a continuation after an output limit,
  a resume after a restart) are refused before anything is sent, with a message saying why. Use a model from another
  provider for unattended work and for subagents.
- **`agy` stays the agent.** Only your latest message is sent; OpenCode's system prompt and tool schemas never are, so
  `agy` is never used as a raw model behind another agent loop. `agy` cannot start Antigravity subagents through
  OpenCode either.
- **No automatic retries.** A failed turn stops after one attempt: OpenCode's own retry is switched off for every
  Antigravity failure, and OpenCode's automatic "continue" after an output limit never reaches `agy`. To try again, send
  the message again.
- **A refused account stays paused.** On a 403 / `PERMISSION_DENIED` the plugin pauses all Antigravity requests and
  never resumes on a timer. Your next message shows an OpenCode form asking whether to try again; only "Try again"
  sends that one message. Nothing launches `agy` for a paused account, model discovery included.
- **No housekeeping turns.** Compaction is produced locally, and a title is the one `agy` already writes for a new
  conversation (or a local one), so OpenCode never spends an Antigravity turn on them.
- **Few processes.** At most 4 `agy` processes (`OPENCODE_AGY_MAX_PROCS`, 1 to 8); idle ones are closed after 15
  minutes and resume transparently.

These rules are pinned by tests (`test/tos.test.ts`, `test/bridge/human.test.ts`) so a change that breaks one fails CI.
