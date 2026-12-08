# Architecture

The plugin is an OpenCode provider whose language model is an `agy acp` session. OpenCode sees an AI SDK
`LanguageModelV3`; behind it, each OpenCode conversation has its own `agy` process speaking ACP over stdio.

This page describes how the code is organised and how a turn flows through it. **Why** it works this way is in
[DECISIONS.md](./DECISIONS.md) (D-numbers), what was checked against a real OpenCode and `agy` is in
[FACTS.md](./FACTS.md) (F-numbers), and the rules every change must keep (R1 to R10) are in
[CONTRIBUTING.md](../CONTRIBUTING.md#rules-every-change-must-keep).

**Contents:**
[Module map](#module-map) · [One turn, end to end](#one-turn-end-to-end) · [Turn state](#turn-state) ·
[Lifecycle](#lifecycle) · [Session start and reset](#session-start-and-reset) · [Failure modes](#failure-modes)

## Module map

Import direction is enforced by `test/architecture.test.ts`: `acp/` imports nothing from `bridge/` or `prompt/`,
`prompt/` imports nothing from `bridge/`, and `src/index.ts` reaches `acp/` and `prompt/` only through `bridge/`.

| Module | Responsibility |
|---|---|
| `src/index.ts` | Plugin wiring only: provider registration, AI SDK hooks, session hooks (context, model.request, compaction, title, retry), event subscriptions, cleanup. |
| `src/tui.ts`, `src/conflict.ts` | Steps aside (with one toast) when OpenCode ships its own `antigravity` provider. |
| `src/status-file.ts` | Display-only status file for local companion plugins (format `v: 1`). |
| `src/mcp-relay.ts` | The `oc` MCP server on 127.0.0.1 that serves OpenCode's tools to `agy` (Code Mode), repairing the two tool-schema shapes Gemini refuses (an `enum` with `""`, an array without usable `items`). |
| `src/acp/protocol.ts` | ACP message types used by the plugin; untrusted results are checked to be objects once, here. |
| `src/acp/process.ts` | `AcpProcess`: spawning `agy acp --stdio --process-per-session`, JSON-RPC, binary lookup, version gate, environment scrubbing, capabilities (`fork`, `additionalDirectories`). |
| `src/acp/catalog.ts` | Model catalogue: discovery probe, fallback list, `thought_level` variants, default limits. Per-model metadata (limits, rates, family, release date) is read in `src/index.ts`'s provider transform from the maker's own OpenCode definition. |
| `src/acp/agy-settings.ts` | Read-only lookup of agy's Tool Permission in its settings file (ACP does not report it); unknown on any failure. |
| `src/bridge/registry.ts` | `SessionBridgeManager`: one agy session per OpenCode session; wires the modules below together; the turn pipeline (`streamTurn`). |
| `src/bridge/session.ts` | `BridgeSession` and its shapes, the session end/change events, `liveSession`, `forgetAgySession`. |
| `src/bridge/native-tools.ts` | agy's own tool calls (read, edit, shell...) as provider-executed OpenCode tool parts; flags guarded calls agy ran without asking. |
| `src/bridge/stream.ts` | Turn output: thinking, text and native tool parts, closing blocks, answering waiting relay calls, usage, the prompt state machine (`nextPromptState`), a new turn, and `doGenerate`'s collected result. |
| `src/bridge/session-start.ts` | `SessionStarter`: starting an agy session (spawn or reuse the process, resume, fork or create the session), joining concurrent starts under `startLock`, and refreshing the session when OpenCode's tool set changes. |
| `src/bridge/turn-events.ts` | `TurnEvents`: ACP `session/update` dispatch into the active turn, and how a turn ends (clean stop, quota, access denied, error). |
| `src/bridge/titles.ts` | `AgyTitles`: the title `agy` generates for each conversation, and OpenCode title requests waiting for it (D8). |
| `src/bridge/lifecycle.ts` | `SessionLifecycle`: idle release, hard and soft resets under `resetLock`, interrupts, deletion and plugin disposal. |
| `src/bridge/relay-calls.ts` | agy's calls to OpenCode tools over the relay (and its questions, D13): queued in the turn, emitted as OpenCode tool calls that end the step, answered from the next request. |
| `src/bridge/catalog-store.ts` | `ModelCatalogStore`: the account's models and plan tier, cached and shared by every plugin load; discovery, refresh rules, live updates. |
| `src/bridge/process-pool.ts` | `ProcessPool`: live `agy` processes, the limit (`MAX_LIVE_PROCS`), idle release, and which were stopped on purpose. |
| `src/bridge/messages.ts` | The plugin's own texts to the person: notices, refusals, sign-in and access-block messages. |
| `src/bridge/tools.ts` | Native tool name/input mapping, relay tool descriptors, the subagent guard (R7). |
| `src/bridge/agy-requests.ts` | What agy asks the person: permission requests (through `decidePermission`, marking asked calls; answered `cancelled` and withdrawn from OpenCode when the turn ends) and questions (OpenCode's question tool per D13, else a form). |
| `src/bridge/permissions.ts` | `modeForAgent`, `decidePermission`: every agy permission request through OpenCode's rules, one-time decisions only; `external_directory` first for folders outside the project, the prompt's fields and tool row (D20). |
| `src/bridge/shell-requests.ts` | `agy`'s commands read by OpenCode's own shell scanner (D22): subcommands, folders, and whether a shell deny rule exists. |
| `src/vendor/opencode/` | OpenCode's shell scanner, copied unchanged from the supported OpenCode version (D22); never edited, pinned by hash. |
| `src/bridge/edit-preview.ts` | The diff an edit permission request shows (D19): the file read, agy's change applied in memory, OpenCode's patch format. |
| `src/bridge/access.ts` | Upstream error classification, host retry policy, the persistent `AccessGate`, the "try again?" question. |
| `src/bridge/human.ts` | R10 `isHumanDriven`: only prompts a person sent reach agy; and the readers of OpenCode's stored conversation that feed it (latest prompt, background results, request kind). |
| `src/bridge/forms.ts` | Asking through OpenCode's form API (`ctx.session.form`). |
| `src/prompt/history.ts` | What history may reach agy: thin prompt, plain-text handoff, sanitizers, local compaction summary. |
| `src/prompt/questions.ts` | agy questions (`elicitation/create`) as OpenCode form fields and back. |

## One turn, end to end

1. OpenCode builds the request. The `context` hook strips OpenCode's system prompt, snapshots the tool list for the
   relay, and records the latest user message's metadata (for R10). The `model.request` hook passes the session id,
   request kind, agent and variant as headers.
2. `doStream` calls `SessionBridgeManager.streamTurn`:
   1. **R10**: refuse unless a person sent it (`isHumanDriven`): no automations, watches, `generate`, or subagent
      sessions.
   2. **Continuation?** If the request carries OpenCode's results for relayed tool calls, feed them to the waiting MCP
      calls and continue the same turn.
   3. **Access block**: if paused, ask "try again?" in a form; otherwise answer with the paused message.
   4. **Catalogue**: background refresh past the TTL; one forced refresh for an unknown model, then a clear error.
3. `startTurn`: wait for a cancelled prompt to settle; `ensureAcpSession` (join, reuse, or start: spawn or reuse the
   process, `initialize` + `authenticate` with a method id, resume, fork, or create with the relay and workspace
   roots); then `configureSession` (model, thinking level, `default`/`plan` mode). What the prompt carries depends on
   what agy's session already has: a fresh session gets the whole history as plain text (`buildTextOnlyHandoffPromptBlocks`);
   a kept session that missed turns on another provider's model gets only those (`buildCatchUpPromptBlocks`); otherwise
   only the latest message. User-role messages count as history only when OpenCode stored them as a person's message or a
   background result, so its discovered instructions never go along.
4. `sendPrompt`: only the latest message (or the handoff text) goes to `session/prompt`. A message the person steers in
   while agy works arrives with the next relayed-tool results and goes to agy as another `session/prompt` in the same
   turn (D16); only the latest prompt's answer ends the turn.
5. ACP `session/update` notifications become stream parts through a lookup table: thoughts, message text, native tool
   calls. agy's own tool permission requests go through `decidePermission`; its questions through a form; its calls to
   OpenCode tools arrive over the relay and are emitted as OpenCode tool calls.
6. The prompt result finishes the turn (`finish` part with usage), or an upstream error stops it (`stopOnAccessDenied`,
   `stopOnQuota`) after one attempt.

## Turn state

A turn has two independent parts. agy's prompt moves through one explicit state, changed only by
`nextPromptState` / `advancePrompt` in `src/bridge/stream.ts` and pinned by a table test:

```
waiting --dispatch--> running --result---> settled
                         |------error----> failed
                         `--refused------> stopped   (quota or access denied: never retried)
running, settled --steer--> running   (a message the person steered in: the next prompt of the same turn, D16)
```

Events outside the table are ignored, so a late result after an upstream stop cannot turn into a success. The output
side is the turn's stream `controller`: attached while OpenCode reads this step, detached while relayed tool calls wait
for OpenCode's results, which arrive as the next request and reattach it (`continueTurnWithToolResults`).

## Lifecycle

- **Start**: lazily, on a session's first Antigravity turn. Nothing runs for other providers, except one model
  discovery at plugin start when the cached catalogue is stale.
- **Keep**: the agy session id is persisted per OpenCode session in plugin storage and resumed after a process restart.
- **Release**: a process is closed 15 minutes after OpenCode reports its session idle (`session.execution.succeeded`,
  `failed` or `interrupted`), or as the least recently used idle one when 4 are live. Each session has its own timer;
  nothing polls. `session.execution.started` cancels the timer and marks the session busy (`inExecution`) until its
  execution ends; OpenCode publishes it before it builds the request, so no release lands between the `context` hook
  and the turn (D18). A turn start also arms the timer, so processes are still released should those events not
  arrive. The agy session id is kept, so the next turn resumes; so is the tool snapshot. Tool-set fingerprints are
  kept as hashes, never as the joined schemas.
- **Events**: Esc and failures cancel the turn and keep the session; deletion closes everything and forgets the id;
  compaction is answered locally and keeps the session; a fork through the latest message is mirrored with
  `session/fork` on the child's first turn; a revert sets agy's session aside (the process stays) and a move replaces
  the process too (`realignSession`), so the next message starts fresh with the remaining history as text.
- **Cleanup**: plugin cleanup (also on a manual reload) disposes every process and closes the relay socket, including
  processes still starting.

## Session start and reset

Starting an agy session takes several awaits (spawn, `initialize`, `authenticate`, resume or create), and a reset,
another turn or a plugin reload can land during any of them. Four fields of `BridgeSession` keep that safe; all code
that starts, reuses or tears down a session's agy process goes through them.

| Field | Set by | Protects |
|---|---|---|
| `startLock` | `startAgySession` and `refreshSessionTools` (a new agy session after a tool change), while one runs | One start or refresh per session. Every other caller of `ensureAcpSession` awaits it and then re-reads the session instead of starting its own process. |
| `startGeneration` | bumped by both resets (`underResetLock`) | A start invalidated mid-flight. `startAgySession` records it and re-checks it (`throwIfStale`) after every await; on a change it disposes its own process without installing it and throws `StaleAcpStartError`, and the start is retried. `configureSession` re-checks it too (`isStaleInstall`) before anything is prompted. |
| `resetLock` | both resets, for their whole duration | No start reads storage or spawns while a reset tears the session down, including the storage removal. `ensureAcpSession` waits for it first. |
| `settlingPrompt` | `sendPrompt`, until agy answers the prompt | No new prompt on a process whose cancelled prompt agy has not finished. Waited for at most `SETTLING_PROMPT_TIMEOUT_MS` (`settlesInTime`); a process that does not answer in time is wedged and replaced. |

Invariants:

- **One process starting per session.** `ensureAcpSession` loops: wait for `resetLock`, then for `startLock`, then
  reuse the live session (opening a new agy session on the same process when OpenCode's tool set changed) or become
  the single starter. A start that still finds a live session at install time adopts it and disposes its own process
  (defense in depth).
- **A stale start never installs.** `startAgySession` and `resumeOrCreateSession` call `throwIfStale()` again before
  every side effect that follows an await (spawning, reading the stored id, resuming, forking, creating, installing),
  not just before install.
- **A reset finishes before anything replaces it.** `underResetLock` publishes its barrier synchronously, before its
  first await, then: waits for an earlier reset, bumps `startGeneration`, waits for the in-flight start, ends the
  running turn, releases the process (`resetSession` disposes it; `softResetForHandoff` keeps it, unless it is wedged,
  and only closes the agy session), forgets the agy session (`forgetAgySession`) and removes the stored id.
- **A busy process is never released.** The process pool only releases a session that has no turn, no start in
  progress (`startLock`), no foreground request still in setup (`foregroundCount`, held by `streamTurn`) and no
  settling prompt (`hasIdleProc`). The idle timer also leaves alone a session whose OpenCode execution is running
  (`inExecution`); the limit's least-recently-used release does not check it, so a missed event can never pin a
  process, and a release there only costs a resume.

**Keep the awaits exactly as written.** Each `await` is a point where another caller can run, and the order of those
points is part of the design. Rewriting `try { await x } catch {}` as `await x.catch(() => {})`, or moving an await
into a helper function, adds async steps and changes which caller wins a race. The race tests pin the order; run them
several times after any change here: `test/bridge/startup.test.ts` (two starters share one process, a reset
invalidates the start, the retry waits for the reset's storage cleanup, a reset during `setModel`) and
`test/bridge/turn-supersession.test.ts` (a follow-up waits for the cancelled prompt to settle; a wedged prompt is torn
down).

## Failure modes

| Failure | What the person sees |
|---|---|
| `agy` missing or too old | An instruction to install or `agy update`; nothing retried. |
| Not signed in | OpenCode's own sign-in error (`provider.auth`, HTTP 401): "Antigravity is not signed in. Run `agy` once, or `agy acp --login`". |
| 403 / `PERMISSION_DENIED` | OpenCode's own auth error (`provider.auth`, HTTP 403); requests pause until the person chooses "Try again", and every message meanwhile gets the same error. |
| Quota | OpenCode's own quota error (`provider.quota`, HTTP 402) with the upstream message; no local timer, no retry. |
| `agy` process exits mid-turn | The turn ends with the exit reason; the next turn starts a new process and resumes. |
| Model not offered | One refresh, then a clear message naming the model. |
| Not human-driven (R10), including OpenCode's own automatic messages | A message naming the source and suggesting another provider's model. |
