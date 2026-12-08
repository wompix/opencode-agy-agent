# opencode-agy-agent

[![CI](https://github.com/wompix/opencode-agy-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/wompix/opencode-agy-agent/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/opencode-agy-agent.svg)](https://www.npmjs.com/package/opencode-agy-agent)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

**Antigravity models, inside OpenCode, as a normal provider.**

The plugin runs Google's own Antigravity CLI (`agy`) through its official Agent Client Protocol server (`agy acp`). `agy`
stays the agent and keeps its own login, context and tools. OpenCode stays the interface: its model picker, permission
prompts, forms, forks and compaction work as they do with any other provider.

> **Read the [Terms of Service notes](#terms-of-service) before you install.** Every request runs on your real Google
> account.

**Contents**
[Quick start](#quick-start) ·
[Requirements](#requirements) ·
[What you get](#what-you-get) ·
[Terms of Service](#terms-of-service) ·
[Documentation](#documentation) ·
[Development](#development) ·
[License](#license)

---

## Quick start

```bash
agy update                               # agy 1.5.25 or later
agy                                      # sign in once, then run /config and set Tool Permission to strict
opencode plugin add opencode-agy-agent   # or: opencode plugin add /path/to/a/checkout
opencode service restart
```

Then pick a model under **Antigravity** in OpenCode's model picker.

## Requirements

| Requirement | Details |
|---|---|
| **OpenCode 2.4.5 or later** | Questions and the "try again" prompt use OpenCode forms, added in 2.4.5. |
| **Antigravity CLI (`agy`) 1.5.25 or later** | Check with `agy --version`; update with `agy update`. If OpenCode cannot find `agy` on its `PATH`, set `AGY_BIN=/path/to/agy`. |
| **Signed in to `agy` once** | In a terminal, run `agy` (or `agy acp --login` over SSH or without a browser). The plugin reuses that login and never sees it. |
| **Tool Permission set to `strict`** | Run `agy`, type `/config`, set Tool Permission to `strict`. This makes OpenCode's permissions decide every edit and command. Without it, `agy` runs whatever its own setting allows without asking OpenCode. It also makes `agy` ask more when you use it on its own. |

### The plugin checks these for you

An `agy` that is missing, too old or signed out gets a message in the conversation saying what to run.

For Tool Permission, the plugin reads `agy`'s setting once at service start (read-only, from
`~/.gemini/antigravity-cli/settings.json`). If it is not `strict`, the first Antigravity turn opens with a one-time
note. If the setting cannot be read, the note comes instead at the end of the first turn in which `agy` changes a file
or runs a command without asking OpenCode.

The plugin never changes `agy`'s settings itself: ACP offers no way to, and the settings file sits next to `agy`'s
login data.

### Recommended: block `agy`'s timers

`agy` can set timers with its own `schedule` tool, and when one fires, `agy` calls the model again by itself, with no
message from you. It does this without asking, even with Tool Permission `strict`, so OpenCode's permissions never see
it. That goes against [only prompts a person sends reach `agy`](./docs/guide/terms-of-service.md), so block it with
`agy`'s own hooks. Add this entry to `~/.gemini/config/hooks.json`, `agy`'s file for your own hooks (create the file if
it does not exist; if it does, add the entry next to your others):

```json
{
  "opencode-block-timers": {
    "PreToolUse": [
      {
        "matcher": "schedule",
        "hooks": [{ "command": "printf '%s' '{\"decision\":\"deny\",\"reason\":\"Timers are not available in OpenCode.\"}'" }]
      }
    ]
  }
}
```

On Windows, where hooks run in `cmd.exe`, use `"command": "echo {\"decision\":\"deny\"}"`. `agy` then refuses the
timer before it is set and tells the model why; the turn carries on normally. Check that it is loaded with
`agy -p "/hooks"`. To also stop `agy` from starting its own subagents, which run without asking and spend more of your
quota, use `"matcher": "schedule|invoke_subagent"`. This changes `agy` when you use it on its own too, which is why the
plugin leaves it to you.

---

## What you get

### Works as with any other provider

- Model picker with thinking levels as variants, refreshed on its own ([D10](./docs/DECISIONS.md#d10-models-refresh-on-their-own-but-never-wastefully)).
- Permissions through OpenCode's own actions and rules ([D3](./docs/DECISIONS.md#d3-permissions-opencode-decides-agy-gets-one-time-answers)),
  with the diff of an edit shown before you allow it ([D19](./docs/DECISIONS.md#d19-edit-permission-requests-show-the-diff)),
  `external_directory` for folders outside the project, and each prompt on its tool's row
  ([D20](./docs/DECISIONS.md#d20-agys-permission-requests-are-asked-as-opencodes-own-tools-ask)).
- Plan agent, steering, forks, references, titles, compaction, and context kept across provider switches
  ([D7](./docs/DECISIONS.md#d7-agy-keeps-its-own-context), [D8](./docs/DECISIONS.md#d8-compaction-and-titles-are-answered-locally),
  [D9](./docs/DECISIONS.md#d9-opencode-features-map-to-acp-capabilities-agy-advertises), [D16](./docs/DECISIONS.md#d16-steering-follows-opencodes-step-boundaries)).
- OpenCode's tools, reachable by `agy` through the `oc` MCP relay ([D6](./docs/DECISIONS.md#d6-code-mode-is-always-on)).
- Background results, delivered with your next message ([D17](./docs/DECISIONS.md#d17-background-results-reach-agy-with-the-persons-next-message)).
- Text and image input.
- Questions as OpenCode question prompts ([D13](./docs/DECISIONS.md#d13-workaround-agys-questions-go-through-opencodes-question-tool)).
- `agy`'s task steps in OpenCode's todo list, with `experimental.todo` on ([how it behaves](./docs/guide/behavior.md)).
- Revert restores files `agy` changed, as OpenCode snapshots the whole working tree each step.

### Deliberately restricted

To keep a person driving and your account safe:

- No subagent, automation or event-driven use, and no automatic retries ([D4](./docs/DECISIONS.md#d4-the-access-block-never-expires-and-only-a-person-clears-it),
  [D5](./docs/DECISIONS.md#d5-a-human-must-be-driving-r10)).
- `agy` runs only in `default` and `plan` mode. `accept-edits` and `auto` would bypass OpenCode's rules.
- No UI of its own: no GUI, status pill or custom slash commands, and `agy`'s own slash commands are not used
  ([D2](./docs/DECISIONS.md#d2-no-ui-of-its-own)).
- `agy`'s Tool Permission must be `strict` (see [Requirements](#requirements)), because ACP cannot change it.

### Not available

- `/connect` sign-in, quota readout, orchestrator model selection, full thinking, PDF, audio or video attachments, and
  OpenCode's formatters and a full diff in the conversation for `agy`'s own edits, and permission rules for `agy`'s
  web search, which `agy` runs without asking (see [known upstream gaps](./docs/guide/known-gaps.md)).
- ACP features the plugin does not use: `session/load`, `session/list`, `auth.logout`, `systemPrompt.append`,
  `autoReview`, `--sandbox` and `--agent` ([D15](./docs/DECISIONS.md#d15-which-acp-and-agy-capabilities-are-used)).
- The "Try again?" form after a refused account does not show live in OpenCode 2.4.5 until you reopen the session
  ([D13](./docs/DECISIONS.md#d13-workaround-agys-questions-go-through-opencodes-question-tool)).

---

## Terms of Service

The plugin only talks to the unmodified, locally installed `agy` over ACP. It never reads or sends OAuth tokens, never
calls Google endpoints itself, never patches or bypasses `agy`, and identifies itself honestly as
`opencode-agy-agent`. Google's written terms allow wrapping the unmodified harness in a third-party interface via ACP.

This is an independent project, not made or endorsed by Google. We try to stay within Google's terms, but you are
responsible for your own usage and your own account: read Google's current terms yourself, and use the plugin at your
own risk (it is provided as is, under the [Apache License 2.0](./LICENSE)). Every request runs on your real Google
account, and Google decides what it enforces. The guide explains a [known caveat](./docs/guide/terms-of-service.md)
about how a Google maintainer reads the terms; if you want no doubt at all, use the `gemini-api-key` or
`agent-platform` [sign-in methods](./docs/guide/sign-in.md).

To keep a person driving, the plugin only passes on prompts you typed, never retries on its own, stays paused after a
refused account until you say otherwise, spends no turns on housekeeping, and runs few processes.

**The full terms, the links to Google's documents, and every safeguard are in the
[Terms of Service and account safety guide](./docs/guide/terms-of-service.md).**

---

## Documentation

| Where | What |
|---|---|
| [docs/guide/](./docs/guide/terms-of-service.md) | Terms of Service, [how it behaves in OpenCode](./docs/guide/behavior.md), [sign-in methods](./docs/guide/sign-in.md), [known upstream gaps](./docs/guide/known-gaps.md). |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | How the code is organised and how a turn flows. |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | Why it works this way: one record per decision. |
| [docs/FACTS.md](./docs/FACTS.md) | What was checked against a real OpenCode and `agy`. |
| [CHANGELOG.md](./CHANGELOG.md) | What changed in each release. |
| [SECURITY.md](./SECURITY.md) | What the plugin does on your machine, and how to report a vulnerability. |

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md). `bun test` never contacts Antigravity or spends quota; trying the plugin in
OpenCode, or the manual checks against a real `agy` described there, does.

## License

Licensed under the [Apache License 2.0](./LICENSE) © 2026 wompix. Redistributions must keep the [NOTICE](./NOTICE) file,
as section 4 of the license requires.
