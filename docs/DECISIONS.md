# Decisions

Short records of choices a contributor might otherwise undo. Each says **what** was decided, **why**, and what it
**costs**. The checked facts behind them are in [FACTS.md](./FACTS.md); the rules R1 to R10 are listed in
[CONTRIBUTING.md](../CONTRIBUTING.md#rules-every-change-must-keep). How the code is laid out is in
[ARCHITECTURE.md](./ARCHITECTURE.md).

Decision numbers (D1 to D22) are cited in code comments and tests, so a number is never reused or renumbered.

| # | Decision | Topic |
|---|---|---|
| D1 | [ACP only, over the unmodified `agy`](#d1-acp-only-over-the-unmodified-agy) | Account safety |
| D2 | [No UI of its own](#d2-no-ui-of-its-own) | Scope and interfaces |
| D3 | [Permissions: OpenCode decides, agy gets one-time answers](#d3-permissions-opencode-decides-agy-gets-one-time-answers) | Account safety |
| D4 | [The access block never expires, and only a person clears it](#d4-the-access-block-never-expires-and-only-a-person-clears-it) | Account safety |
| D5 | [A human must be driving (R10)](#d5-a-human-must-be-driving-r10) | Account safety |
| D6 | [Code Mode is always on](#d6-code-mode-is-always-on) | Tools |
| D7 | [agy keeps its own context](#d7-agy-keeps-its-own-context) | Sessions |
| D8 | [Compaction and titles are answered locally](#d8-compaction-and-titles-are-answered-locally) | Sessions |
| D9 | [OpenCode features map to ACP capabilities agy advertises](#d9-opencode-features-map-to-acp-capabilities-agy-advertises) | Sessions |
| D10 | [Models refresh on their own, but never wastefully](#d10-models-refresh-on-their-own-but-never-wastefully) | Models |
| D11 | [The status file stays](#d11-the-status-file-stays) | Scope and interfaces |
| D12 | [Account switches](#d12-account-switches) | Models |
| D13 | [WORKAROUND: agy's questions go through OpenCode's `question` tool](#d13-workaround-agys-questions-go-through-opencodes-question-tool) | Scope and interfaces |
| D14 | [Model metadata comes from OpenCode's own definition of the same model](#d14-model-metadata-comes-from-opencodes-own-definition-of-the-same-model) | Models |
| D15 | [Which ACP and agy capabilities are used](#d15-which-acp-and-agy-capabilities-are-used) | Reference |
| D16 | [Steering follows OpenCode's step boundaries](#d16-steering-follows-opencodes-step-boundaries) | Sessions |
| D17 | [Background results reach agy with the person's next message](#d17-background-results-reach-agy-with-the-persons-next-message) | Sessions |
| D18 | [Idle release follows OpenCode's execution events](#d18-idle-release-follows-opencodes-execution-events) | Processes |
| D19 | [Edit permission requests show the diff](#d19-edit-permission-requests-show-the-diff) | Account safety |
| D20 | [agy's permission requests are asked as OpenCode's own tools ask](#d20-agys-permission-requests-are-asked-as-opencodes-own-tools-ask) | Account safety |
| D21 | [Waits follow events, not timers](#d21-waits-follow-events-not-timers) | Processes |
| D22 | [agy's commands are checked with OpenCode's own shell scanner](#d22-agys-commands-are-checked-with-opencodes-own-shell-scanner) | Account safety |

---

## D1. ACP only, over the unmodified `agy`

**Decision.** The plugin only spawns the stock `agy acp --stdio --process-per-session` and speaks ACP to it. It never
reads credentials, calls Google endpoints, patches `agy`, or decompiles it. Questions about how `agy` behaves are
answered from public sources only: ACP calls, `agy`'s README and CHANGELOG and the ACP specification (checked out
read-only in `references/`), and files `agy` writes for its user (settings, logs). The `agy` binary itself is never
inspected, not even with `strings`.

**Why.** Antigravity Additional Terms section 6 and the FAQ entry on third-party software permit "running the
unmodified Antigravity harness through its supported interfaces", including "wrapping it with a third-party user
interface (for example via Agent Client Protocol)". They prohibit using OAuth tokens directly in third-party software,
modifying or bypassing the runtime, repurposing the harness "as a raw model proxy for an external agent loop or
inference backend", and pooling or reselling entitlements. A Google maintainer added on
`google-antigravity/antigravity-cli` issue 1493 (12 Nov 2026) that on consumer OAuth, `agy acp` as a backend worker
inside another agent harness or orchestrator is not permitted, while a human-driven interactive ACP client is (D5).

**Cost.** Anything `agy` does not expose over ACP (quota, sign-in through `/connect`, orchestrator planner choice) is
unavailable.

**Enforced by** `test/tos.test.ts`.

---

## D2. No UI of its own

**Decision.** No Desktop GUI, popover, status pill, RPC, or custom slash commands. Everything goes through OpenCode's own
surfaces: model picker, variants, permission prompts, forms, session errors.

**Why.** A native provider has no UI of its own, and every custom surface had to be maintained against OpenCode's
experimental GUI API.

---

## D3. Permissions: OpenCode decides, agy gets one-time answers

**Decision.** `agy` runs in `default` mode (or `plan` for OpenCode's plan agent). Every `session/request_permission` is
decided by `ctx.permission.assert` with a `save` list; `agy` only receives `allow_once` or `reject_once`, never
`allow_always`. A request without a known agent is refused. Requests use OpenCode's own actions and resource forms
(`edit` with project-relative paths and `*` saved like OpenCode's edit tool, `shell` with the exact command, `read`,
`grep`, `webfetch`; other kinds stay `antigravity.<kind>`), so one set of rules governs OpenCode's tools and `agy`'s.

`agy` only sends a request when its own Tool Permission setting leaves the action open, and ACP offers no way to change
that setting, so the README tells people to set it to `strict`. The plugin reads the setting once at service start
(read-only, from `agy`'s `settings.json`) and opens the first Antigravity turn with a one-time note when it is not
`strict`; when it cannot be read, a note follows the first action `agy` took without asking. Mode changes `agy` reports
on its own (`current_mode_update`, or `mode` in `config_option_update`) make the next turn set the mode again.

**Why.** OpenCode's rules stay the single source of truth; "always allow" is stored where the person can see and revoke
it.

**Cost.** Out of the box, `agy`'s edits and commands ask unless the person's rules allow them. A refused switch into
`plan` fails the turn; a refused switch to `default` is tolerated (`agy` without the option still works).

---

## D4. The access block never expires, and only a person clears it

**Decision.** A 403 / `PERMISSION_DENIED` trips a persisted block. It survives reloads, has no timer, and stops model
discovery too. It is cleared only when the person, on their next message, answers an OpenCode form with "Try again".

**Why.** Retrying a refused account automatically is the loop that turns a temporary block into a suspension.

**Not chosen.** OpenCode's `needs_auth` connection state with a `command` sign-in method: a check on an isolated
OpenCode showed a command method stores the command's output as a credential (an R1 risk for `agy acp --login`) and
needs a connection the plugin deliberately does not have.

---

## D5. A human must be driving (R10)

**Decision.** `isHumanDriven` refuses: request kinds other than `primary`, prompts from automations
(`metadata.automation`) or event watches (`metadata.source === "console.watch"`), and subagent child sessions
(`Session.Info.parentID`). Forks (`Session.Info.fork`) are allowed.

A new prompt must also be a message a person wrote: `isPersonsPrompt` refuses when the newest stored `user` or
`synthetic` message is OpenCode's own (`synthetic`: a continuation after an output limit, a resume after a restart,
discovered instructions), which OpenCode hands the model as a user message. This is checked after the relayed-tool
continuation, which only returns results `agy` asked for.

Both checks fail closed. A lookup is tried twice; if OpenCode still cannot say whether the session is a subagent's or
who wrote the message, the request is refused with a note saying nothing was sent and that it can be sent again.
OpenCode's resume after a restart is still recognized by its own wording (`isRestartResume`) and named as such. The
local compaction summary (D8) uses the same stored record to leave OpenCode's own messages out, and leaves out every
user-role message when it cannot be read.

**Why.** A Google maintainer (issue #1493) drew the line at human-driven interactive use; unattended traffic and `agy`
acting as a worker for another agent loop are the patterns most likely to be treated as abuse.

**Cost.** Antigravity cannot be used for automations or as a subagent model. A script looping `opencode run` cannot be
told apart from typing.

---

## D6. Code Mode is always on

**Decision.** `agy` always gets exactly one MCP server, `oc`, on 127.0.0.1 with a per-process secret. There is no
opt-out. The relay binds only on the first Antigravity turn.

**Why.** A switch that turned the relay off would give a second, plain-ACP mode with different behavior to maintain and test, so there is one mode.

---

## D7. agy keeps its own context

**Decision.** The plugin starts a new `agy` session only when it must:

- a conversation's first turn;
- a relayed-tool change (`agy` caches its tool list per session, verified on `agy` 1.5.25);
- a failed resume;
- a fork from an earlier message;
- a revert or move of the conversation (`session.revert.committed`, `session.moved`: `agy`'s session holds the reverted
  turns, or works in the old directory).

Esc and failed turns keep the session, and so does a return from another provider's model: `agy` is caught up with only
the turns it missed, as plain text (`buildCatchUpPromptBlocks`), and keeps everything it knew. A fresh session gets the
whole history as plain text instead. Both include only what OpenCode stored as a person's message, a background result,
or a model's reply, never its own instructions. Compaction keeps the session and is answered locally. Agent switches
keep it (the tool fingerprint covers only relayed tools). Forks through the latest message use `session/fork`.

**Why.** A new session costs a launch, loses `agy`'s context and caches, and resends history as capped plain text, which
costs usage.

**Not chosen.** Disposing the session on interrupt, failure and compaction.

---

## D8. Compaction and titles are answered locally

**Decision.** The `compaction` hook returns a local plain-text summary, so OpenCode makes no model request for it. The
models declare no compaction type: OpenCode 2.4.5 rejects `native` compaction for AI SDK providers when it resolves the
model (`Provider compaction is not supported`), which failed every request. OpenCode's default (summary) compaction is
used, and the hook answers it locally.

For a conversation that runs on `agy` (OpenCode's session model is an Antigravity model; without one, the title model
is), the `title` hook answers OpenCode's title request with the title `agy` generated on its own (F31), waiting up to
20 s for it, whatever the title model is: no model is asked, not even a title model of another provider. When `agy`'s
title does not come, a title model of another provider runs as configured, and an Antigravity title model gets a local
title from the person's first message, taken out of OpenCode's framed request (F32). The plugin never renames a
conversation itself: `agy`'s title only ever reaches OpenCode as the answer to its own title request.

**Why.** Housekeeping must not spend `agy` turns (R6). `agy` already pays for a title with a background request no ACP
option turns off, so asking another model for a second one is waste. OpenCode owns titles for every provider: it asks
once, at the first prompt of an untitled conversation, and drops the answer if the conversation was renamed meanwhile, so
renames stick, and a conversation that later switches models (or comes back to `agy` with a fresh `agy` session, whose
new title arrives too) keeps the title it has.

---

## D9. OpenCode features map to ACP capabilities agy advertises

**Decision.** Forks use `session/fork` only when OpenCode forked through the parent's latest message and the parent has
had no turn since (`agy`'s stable fork copies the whole session). OpenCode references become `additionalDirectories` on
new, resume and fork. Both are sent only when `initialize` advertises them. `agy`'s questions are OpenCode forms, mapped
like OpenCode maps MCP elicitations.

**Why.** Each is the native counterpart of an OpenCode feature and adds no extra traffic beyond the request it replaces.

---

## D10. Models refresh on their own, but never wastefully

**Decision.** Refresh:

- at plugin start, when the cache is stale or the tier unknown;
- past the 6-hour TTL (at most once per 10 minutes);
- once per unknown model;
- after `config.updated` (debounced, only once Antigravity was used and the cache is older than 5 minutes);
- never while blocked.

A session start whose result lists the same full model list counts as a refresh: the catalogue is fresh again without
a separate discovery process (its stored timestamp is rewritten at most hourly).

The catalogue and plan tier are shared by every plugin load in a process, so a service restart (one load per project
location) asks `agy` at most once. A changed catalogue always reloads the provider.

**Why.** The picker should show what the account offers without a restart, and every refresh launches `agy`.

---

## D11. The status file stays

**Decision.** `~/.local/state/opencode/antigravity.json`, format `v: 1`, is kept and its shape is pinned by
`test/status-file.test.ts`.

**Why.** The maintainer's other local plugins read it, and OpenCode has no native slot for a third-party plan tier.

---

## D12. Account switches

**Decision.** Only `credential.switched` events for this provider's own integration id reset the tier and catalogue.

**Why.** Other providers' account switches must not wipe the Antigravity model list or launch `agy`. The plugin has no
OpenCode integration, so in practice the handler is idle; `agy` owns its login.

---

## D13. WORKAROUND: agy's questions go through OpenCode's `question` tool

**Status.** Temporary workaround for an OpenCode 2.4.5 bug. Remove it when OpenCode fixes the bug.

**Problem.** OpenCode publishes forms that a plugin creates (`ctx.session.form.create`) without a location, and the TUI
drops events without one, so plugin forms only appear after the session is reopened. Verified on an isolated OpenCode
2.4.5 and reported upstream as https://github.com/anomalyco/opencode/issues/68534 (the issue holds the cause, a
reproduction and a suggested fix).

**Workaround.** When the session has OpenCode's `question` tool, `agy`'s questions are emitted as a `question` tool call
in the running turn, which OpenCode runs inside the session and shows live. The answers are read from the call OpenCode
stores (`metadata.answers` via `ctx.session.context`, the question tool's structured result). Only when that cannot be
read is the tool's model-facing text parsed by `src/prompt/question-tool.ts`, whose expected wording is pinned by a test
copied from OpenCode's `toModelContent`. The form route (`src/prompt/questions.ts`, `src/bridge/forms.ts`) stays and is
used when the question tool is unavailable.

**Not covered.** The access-block "Try again?" form (D4) still uses a plugin form; until the fix, reopen the session to
see it (it only appears after Google refused the account).

**Undo.** Delete `src/prompt/question-tool.ts` and its test, and the code marked `WORKAROUND (D13)` in
`src/bridge/agy-requests.ts`, `src/bridge/relay-calls.ts` and `src/bridge/stream.ts`.

---

## D14. Model metadata comes from OpenCode's own definition of the same model

**Decision.** Name, thinking variants and capabilities come from `agy` (text and images in, tools, no temperature).
Limits, rates, family and release date come from OpenCode's own definition of the same model id, read in the provider
transform from the editor's source definitions (inactive providers included): the maker's (`google` for Gemini,
`anthropic` for Claude) when it lists the id, otherwise any providers' definitions of that exact id when they all agree.
A model with no such definition keeps default limits and unknown rates.

**Why.** That is the models.dev data OpenCode builds its own providers from, it follows models.dev refreshes (OpenCode
reloads providers, which reruns the transform), and an exact id never picks up a reseller's copy, a "Fast" variant or an
older model with a prefix id.

**Cost.** Rates are display only (turns spend plan quota). PDFs, audio and video are not offered: `agy` does not pass
them to the model (F14).

---

## D15. Which ACP and agy capabilities are used

| Capability | Used | Notes |
|---|---|---|
| `session/new`, `session/resume`, `session/close` | yes | one `agy` session per OpenCode session, resumed after a restart (D7) |
| `session/fork`, `additionalDirectories` | yes, when advertised | D9 |
| `session/load`, `session/list` | no | OpenCode owns the session list |
| Text and image prompt parts | yes | embedded resources are not sent: `agy` drops binary ones (F14) |
| MCP over HTTP | yes | the `oc` relay (D6); needs `--process-per-session` |
| `thought_level` | yes | model variants; pruned when `config_option_update` drops it |
| `mode` | `default` and `plan` only | `accept-edits` and `auto` would bypass OpenCode's rules (D3) |
| Elicitation forms | yes | through OpenCode's `question` tool for now (D13) |
| Steering (a second `session/prompt` during a turn) | yes | at OpenCode's step boundaries, person-written only (D16, F19) |
| `agent_thought_chunk` | yes | OpenCode reasoning parts (F11) |
| Sign-in methods | through `agy` only | the plugin never touches them (R1) |
| `auth.logout` | no | not needed for a provider |
| `_meta.antigravity.tier` | yes | plan tier, display only (D11) |
| `_meta.antigravity.systemPrompt.append` | no | R5 |
| `_meta.antigravity.autoReview` | no | semantics undocumented |
| `agy` slash commands | no | D2, D5 |
| `session_info_update` (titles) | yes | the answer to OpenCode's own title request, never a rename (D8, F31) |
| `agy`'s `update_steps` tool | shown as OpenCode's `todowrite` | fills OpenCode's todo list; display only, agy runs it (F26) |
| Client `fs` and `terminal` capabilities | no | agy 1.5.25 never calls them (F27); re-check after an `agy` upgrade |
| `--sandbox`, `--agent`, `--log-file`, `--disable-telemetry` | no | `--agent` is billed at a higher quota rate |

---

## D16. Steering follows OpenCode's step boundaries

**Decision.** A message the person sends while `agy` works is steered into `agy`'s running turn when OpenCode delivers
it, which OpenCode does at a step boundary. For this provider that is the request carrying the results of the OpenCode
tools `agy` called: the bridge answers the tool calls, then sends the steered message as another `session/prompt`, which
`agy` folds into the turn (F19); only the latest prompt's answer ends the turn. When no tool boundary comes, OpenCode
delivers the message after `agy`'s turn, and it becomes the next prompt as usual. Each steered message is sent only when
OpenCode stored it as the person's own `user` message and it passes R10; OpenCode's own messages delivered at the same
boundary are never sent, and an unconfirmable one is not sent and is reported in the turn.

**Why.** This is OpenCode's own steering contract; its `claude-agent` provider adds steered messages at the same point.

**Not chosen.** Sending a message as soon as it is queued (`session.inbox.enqueued`): OpenCode lets the person cancel or
change a queued message before delivery, and it would also deliver it again afterwards.

---

## D17. Background results reach agy with the person's next message

**Decision.** Work `agy` starts through a relayed OpenCode tool can finish after its turn: a subagent (always in the
background), a Code Mode script past its timeout, a background shell or media job. OpenCode then adds the result as a
`synthetic` `<background-result>` message with the job's `metadata.source` and wakes the session on its own. That wake
sends `agy` nothing (R10); the person sees a short note instead. The person's next message carries the results that
arrived since `agy`'s last turn, ahead of the message itself. A result OpenCode delivers at a step boundary while
`agy`'s turn runs joins that turn like a steer (D16). A message counts as a background result only when OpenCode's
stored copy says so (`isBackgroundResult`); when the stored conversation cannot be read, none is passed on.

**Why.** OpenCode's own flow is an automatic wake, but an unattended `agy` turn is what R10 forbids. Handing the results
over with the person's next message keeps them usable (the relayed `subagent` tool is otherwise useless) while every
`agy` turn still starts from a person. They are the output of work `agy` itself started, like a tool result.

---

## D18. Idle release follows OpenCode's execution events

**Decision.** A session's `agy` process is released 15 minutes after OpenCode reports the session idle
(`session.execution.succeeded`, `failed` or `interrupted`), with one unref'd timer per session.
`session.execution.started` cancels it and marks the session busy until its execution ends. A turn start also arms the
timer, as a fallback that needs no event. The 15 minutes stay the plugin's own: OpenCode 2.4.5 has no inactivity notion
(its `inactivity` interrupt reason is never published), and `session.status` / `session.idle` are declared but not
published by core.

**Why.** Native and exact. `session.execution.started` comes before the `context` hook (which builds the session's tool
snapshot), so no release can land between that hook and the turn, even though OpenCode awaits other work between the
two. The gap is closed by OpenCode's own signal rather than by a plugin-side guess. The least-recently-used release at
the process limit does not depend on the events, so a missed event can never keep a process alive for good.

**Not chosen.** A periodic sweep (for example every 60 seconds). It polls, and it could release a process in exactly
that gap between the `context` hook and the turn.

---

## D19. Edit permission requests show the diff

**Decision.** When agy asks to edit or write a file, the plugin reads the file (read-only, at most 1 MB), applies the
change agy asks for in memory, and adds the result to OpenCode's permission request as OpenCode's own edit tool does:
`metadata.files` with the patch (the TUI draws it as a diff) and `metadata.input` with `path`, `oldString`,
`newString` or `content` (the desktop prompt lists these). The patch is made with the same `diff` library and format as
OpenCode's `fileDiff`. A change that does not apply cleanly (target missing, or found more than once without
`AllowMultiple`) gets no preview rather than a guess. Paths `agy` reports in resolved form count as inside the project
when the project was opened through a symlink (F28).

**Why.** The permission prompt is where the person decides, and with OpenCode's own tools they see the change there.
OpenCode keeps no diff for a provider-executed edit afterwards (F13), so before is the only place to show it.

**Cost.** One local file read per edit request, and a runtime dependency (`diff`). The request's action, resources
and rules are the same with or without a preview.

---

## D20. agy's permission requests are asked as OpenCode's own tools ask

**Decision.** Beyond the action itself (D3), each request carries what OpenCode's own tools add:

- **Folders outside the project.** A file agy reads or changes outside the project is first asked as
  `external_directory` for its folder (`<folder>/*`), as OpenCode's file tools do; refusing it refuses the action. A
  command is asked the same way for its working directory (`Cwd`) and for every folder OpenCode's own shell scanner
  finds it working in (D22). A folder change the scanner cannot resolve (`cd $VAR`, a backtick, `cd -`) asks for
  every folder (`*`) and saves nothing, one step stricter than OpenCode, which asks about no folder then; a command the
  scanner cannot analyze at all does the same, as OpenCode does. Relative file paths are resolved against the project,
  and a path is judged by where it really leads, so a symlink inside the project that points out counts as outside;
  the request still names the path as given, so a person's rule for `/etc/*` matches `/etc/hosts`. Resolved paths
  count as inside the project (D19).
- **What the prompt shows.** `metadata.input` holds the action's fields in OpenCode's names (`command`, `workdir`,
  `path`, `pattern`, `url`, and the edit fields of D19); the desktop prompt lists them. `url` and `parentDir` are also
  set where the TUI prompt reads them for its title.
- **Which tool row.** When OpenCode has stored the row of agy's call, the request names it as its `source`, so the
  prompt shows on that row as with OpenCode's own tools. OpenCode reports each row as it reads the call
  (`session.tool.input.started`); a request asked a moment before that report waits for it, not for a timer (D21).
  Without a row the prompt is shown on its own.

**Why.** A person's rules should govern agy exactly as they govern OpenCode's tools, including rules for other folders,
and a prompt should say what it asks about.

**Cost.** One more prompt for a path outside the project when the person's rules ask for `external_directory`
(OpenCode's default rules allow every folder, F29), and one read of the stored conversation per request to find its row.
agy's web search sends no request at all (F29), so no OpenCode rule can apply to it.

---

## D21. Waits follow events, not timers

**Decision.** When the plugin has to wait for something, it waits for the event that says it happened, as OpenCode's
own providers do, never for a set time:

- **Relayed tool calls** go out to OpenCode as soon as every call agy announced (`mcp_oc_*`, F25) has reached the
  relay, so calls agy makes together share one step; one call on its own goes out at once. An announced call that ends
  without arriving stops being waited for.
- **Forms** are answered when OpenCode reports `form.replied` or `form.cancelled`; nothing polls their state.
- **A permission request's tool row** comes from `session.tool.input.started` (D20). Nothing waits for it when it
  cannot come: before OpenCode has reported any row in this process, or for a call still queued between steps.

Timers remain only as caps on something that should end on its own: ACP request timeouts, the 2 s bound on a cancelled
prompt settling, the stop-then-kill grace for an `agy` process, the relay's close, and a 2 s failsafe on the tool-row
wait should OpenCode stop publishing its event. Each ends early the moment its event arrives. Idle release (D18) and
catalogue refresh (D10) are policies, not waits.

**Why.** A fixed delay is either too short (the thing has not happened yet) or too long (the person waits for
nothing). Events are exact, and they are how OpenCode's own providers behave.

**Cost.** The plugin depends on three OpenCode events (`form.replied`, `form.cancelled`, `session.tool.input.started`);
without them forms are not offered and prompts show without a tool row, never later.

---

## D22. agy's commands are checked with OpenCode's own shell scanner

**Decision.** An `agy` command is asked as OpenCode's shell tool asks (`core/src/shell/permissions.ts`), using
OpenCode's own scanner, vendored unchanged from the supported OpenCode version (`src/vendor/opencode`):

- **Each subcommand is a resource.** `git status; curl … | sh` is asked as `git status`, `curl …` and `sh`, and
  OpenCode allows only when every one is allowed and denies when any is denied. Commands inside `$(...)`, loops,
  functions and subshells are found too.
- **"Always allow" saves OpenCode's own pattern** for each subcommand (`git status *`, `npm test *`), not the exact
  command line.
- **Folders** are the ones the scanner finds the command working in (D20).
- **A command the scanner cannot analyze** (an unterminated quote, a heredoc it cannot follow, and the like) is asked
  whole, saves nothing and asks `external_directory` for every folder. It is refused outright when the agent's or the
  session's rules contain a `shell` deny rule (OpenCode's `PermissionPolicy.hasDeny`), or when those rules cannot be
  read, as OpenCode refuses it: the deny rule cannot be matched against subcommands nobody found.
- **A command with no readable text** (no `CommandLine`) is refused, as an edit without a path is (D3): a rule cannot
  match a title.

**Why.** OpenCode's patterns are anchored and `*` matches anything, `;` and `|` included (`core/src/util/wildcard.ts`).
Asked as one string, `git status; curl … | sh` matched a `git *` allow rule and ran unasked, and `ls && rm -rf ~`
slipped past an `rm *` deny rule. OpenCode's own shell tool is safe from this only because it splits first, and `agy`
chains commands as a matter of course (its CHANGELOG: it "chains related shell commands into a single command").
Plugins cannot reach the scanner (it is in no published package), and a scanner of the plugin's own would drift from
OpenCode's; a copy of OpenCode's keeps the two checks identical.

**Cost.** About 3,200 lines of OpenCode's code to keep current: when the supported OpenCode version moves, the files
are copied again and their hashes in `test/vendor/opencode-shell.test.ts` updated (that test fails on any edit, and
on any difference from `references/opencode` when the checkout is present). The scanner needs to know the shell: the
person's `$SHELL`, or PowerShell on Windows, as `agy` uses; which shell `agy` really runs is not reported over ACP.
Someone whose rules allow a command prefix now gets asked about the other parts of a chained command, as OpenCode's own
shell tool asks.
