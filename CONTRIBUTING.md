# Contributing to opencode-agy-agent

Thanks for helping. This plugin runs Google's own `agy` through ACP and keeps a person in charge of every request, so it
protects users' Google accounts before anything else. Changes that add automation, subagent use, auto-approval or a UI
of the plugin's own will be declined ([D2](./docs/DECISIONS.md#d2-no-ui-of-its-own), [D3](./docs/DECISIONS.md#d3-permissions-opencode-decides-agy-gets-one-time-answers),
[D5](./docs/DECISIONS.md#d5-a-human-must-be-driving-r10)). Read the [rules](#rules-every-change-must-keep) before you start.

**Contents**
[Quick start](#quick-start) ·
[Rules](#rules-every-change-must-keep) ·
[Code layout and style](#code-layout-and-style) ·
[Testing](#testing) ·
[Checks against a real OpenCode or agy](#checks-against-a-real-opencode-or-agy) ·
[Pull requests](#pull-requests) ·
[Releasing](#releasing) ·
[License](#license-of-contributions)

---

## Quick start

```bash
bun install
```

| Command | What it does |
|---|---|
| `bun run typecheck` | `tsc`, including tests |
| `bun run check` | Biome format and lint (`bun run fix` applies fixes) |
| `bun test` | Runs only `test/` (see `bunfig.toml`). Never contacts Antigravity and never spends quota: `agy` is replaced by a guard that refuses to run (`test/setup.ts`). |
| `bun run refs` | Optional: read-only upstream sources in `references/` (git-ignored) |

To try a change in OpenCode, add the checkout as a plugin and restart the service. **Every message you then send to an
Antigravity model is a real turn on your Google account and spends your Antigravity quota**, exactly as normal use
does:

```bash
opencode plugin add /path/to/opencode-agy-agent
opencode service restart
```

Read the [architecture notes](./docs/ARCHITECTURE.md) and the [decision records](./docs/DECISIONS.md) first;
[docs/FACTS.md](./docs/FACTS.md) lists what was checked against a real OpenCode and `agy`.

### Upstream references

`bun run refs` checks out OpenCode, the Antigravity CLI repository (README and CHANGELOG only: `agy` is closed source and
is never decompiled or inspected, not even with `strings`) and the ACP specification, each at the version installed on
your machine. Run it again after upgrading OpenCode or `agy`, and read the CHANGELOGs for anything that affects the
plugin.

---

## Rules every change must keep

These protect users' Google accounts. Most are pinned by `test/tos.test.ts`, `test/bridge/human.test.ts` and
`test/bridge/permissions.test.ts`; a failing one means the change is wrong, not the test.

| Rule | What it requires |
|---|---|
| **R1** | Never read, copy, log or relay OAuth tokens or anything in agy's credential store. agy owns its login. |
| **R2** | Never call Google endpoints. The only network listener is the relay on 127.0.0.1. |
| **R3** | Identify honestly: `clientInfo.name` is `opencode-agy-agent`. |
| **R4** | Spawn the stock `agy` with documented flags only: `acp --stdio --process-per-session`. |
| **R5** | Never override agy's system instructions (no `systemPrompt`); send only the latest message or the plain-text handoff, never OpenCode's system prompt or tool schemas. |
| **R6** | Never spend an agy turn on housekeeping (titles, compaction). |
| **R7** | Refuse subagent calls that would start another Antigravity model from inside agy. |
| **R8** | No automatic retries: OpenCode's retry hook is vetoed for every Antigravity failure (`applyRetryPolicy`); an access block never expires on a timer and blocks model discovery too. |
| **R9** | Never auto-approve: every permission request goes through OpenCode's rules, agy only gets one-time decisions. |
| **R10** | Only prompts a person sent reach agy (`isHumanDriven`, `isPersonsPrompt`): no automations, watches, `generate` requests, subagent sessions, or messages OpenCode wrote itself (`synthetic`). OpenCode's results of background work agy started reach agy only with the person's next message, or within their running turn (D17). |

Two more rules apply to every change:

- Nothing runs for people who do not use an Antigravity model: start `agy` and the relay lazily.
- Plugin cleanup must leave no `agy` process and no open socket (a manual reload runs cleanup then setup).

---

## Code layout and style

- **Import direction** is tested (`test/architecture.test.ts`):
  - `acp/` imports nothing from `bridge/` or `prompt/`.
  - `prompt/` imports nothing from `bridge/`.
  - `src/index.ts` reaches `acp/` and `prompt/` only through `bridge/`.
- **Types:** no `as any` in `src/bridge/` or `src/index.ts`; decode untrusted ACP data once, in `acp/`.
- **Comments:** each module starts with a short header: purpose, what it must never do, its invariants. Comments
  explain why, not history.
- **Decisions:** a change that adds or reverses a design choice gets a short entry in
  [docs/DECISIONS.md](./docs/DECISIONS.md) (the next D-number), with what was decided, why, and what it costs.

## Testing

- Tests live under the area they cover (`test/acp/`, `test/bridge/`, `test/prompt/`), one file per module or behaviour
  (`test/bridge/steering.test.ts`). Shared fakes are in `test/helpers/`.
- Tests never launch the real `agy`: `test/setup.ts` points `AGY_BIN` at `test/helpers/no-real-agy`, which refuses,
  so a test that forgets its fake process fails with a message saying why instead of running on your account
  (`test/no-real-agy.test.ts` pins this). Give the bridge a fake: `createProc` and `discoverModels` with
  `test/helpers/fake-acp-process.ts`.
- bun's per-test timeout cannot stop code stuck in a synchronous loop (its timer never gets to run). A run that hangs
  must be stopped by hand, and one left behind by a closed terminal keeps a core busy until it is: check for stray
  `bun test` processes after an interrupted run. CI caps each job at 10 minutes for the same reason.

---

## Checks against a real OpenCode or agy

> **These checks use your real Antigravity account.** Anything that sends `agy` a prompt (`session/prompt`, or a message
> to an Antigravity model in OpenCode) is a real model turn: it spends your Antigravity quota and is subject to
> Google's terms, like any use of `agy`. `bun test` never does this; only the manual checks below can. Read
> [the Terms of Service notes](./docs/guide/terms-of-service.md) first, prefer checks that send no prompt, and use the cheapest model
> and effort. To keep them off your Antigravity plan, use the `gemini-api-key` [sign-in method](./docs/guide/sign-in.md);
> those turns are then billed to that key's Google Cloud project instead.

### OpenCode server behavior

Use an isolated service so nothing touches your own sessions.

1. Point `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` at a scratch directory.
2. Run `opencode service set port <free port>` and `opencode service start`.
3. Load a probe plugin through a project `opencode.json`.
4. Query it with `opencode api ... '/api/plugin?location%5Bdirectory%5D=<dir>'` until it is active.
5. Stop it with `opencode service stop` under the same environment, and delete the scratch directory.

Never stop or restart your normal service.

### agy behavior

- Prefer calls without a prompt: `initialize`, `session/new`, `session/resume`, `session/fork`, `session/close`. These
  start `agy` and talk to Google but run no model turn, so they spend no quota.
- When a prompt is unavoidable, use the cheapest model and effort (for example `gemini-4-hydrogen-low`), a throwaway
  directory and a trivial prompt, and reject every permission request.

### The TUI

Scripts cannot drive the TUI; a person has to look at TUI rendering.

---

## Pull requests

Before you open one:

- [ ] `bun run typecheck`, `bun run check` and `bun test` pass.
- [ ] No rule R1 to R10 is weakened, and no test that pins one was changed to make the change pass.
- [ ] New behavior has a test next to the feature it covers.
- [ ] Docs match the change: `README.md`, `docs/guide/`, `docs/ARCHITECTURE.md`, and `docs/DECISIONS.md` where a choice changed; add a line to `CHANGELOG.md`.
- [ ] Anything checked against a real OpenCode or `agy` is recorded in [docs/FACTS.md](./docs/FACTS.md).

Report security problems as described in [SECURITY.md](./SECURITY.md), not in a public issue.

## Releasing

1. Set the same version in `package.json` and `CLIENT_VERSION` in `src/acp/process.ts` (a test checks they match; the
   relay's `serverInfo.version` follows `CLIENT_VERSION`).
2. Commit, tag `vX.Y.Z` and push the tag. The `publish` workflow runs typecheck, check and test, verifies the tag
   matches `package.json`, and publishes to npm with provenance through OIDC trusted publishing (no stored token).

## License of contributions

This project is under the [Apache License 2.0](./LICENSE). Under section 5 of that license, a contribution you submit is
under the same terms unless you say otherwise.
