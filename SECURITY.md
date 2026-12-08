# Security Policy

opencode-agy-agent runs Google's `agy` for you and sits between it and OpenCode, so its security model is mostly about
what it refuses to touch: your credentials, Google's endpoints and anything you did not ask for. This page says what the
plugin does on your machine and how to report a problem.

---

## Reporting a vulnerability

**Please do not post details of a security issue in a public issue.** That includes credential exposure, unintended
network binding, cross-session leakage and a permission bypass.

Report it privately instead:

1. Go to https://github.com/wompix/opencode-agy-agent/security/advisories/new (Security, Advisories, Report a
   vulnerability).
2. Describe what you found, how to reproduce it, and which plugin, OpenCode and `agy` versions you used.

This is a one-person project, so replies are best effort and there is no guaranteed response time. I will acknowledge a
report, fix confirmed problems as soon as I can, and credit you in the release notes unless you prefer not to be named.

### Supported versions

Only the latest release gets fixes. The plugin is `0.x`, so expect fixes to arrive as a new release, not a backport.

### What counts

In scope:

- The plugin reading, logging or relaying `agy`'s credentials or OAuth tokens.
- The plugin calling Google endpoints, or listening on anything other than the loopback relay.
- A way to reach the relay without its bearer token, or from another machine.
- A permission bypass: `agy` running an edit or command that OpenCode's rules did not allow.
- Leakage of one conversation's content into another.
- OpenCode's system prompt or tool schemas reaching `agy`.

Out of scope:

- Behavior of `agy`, Antigravity or Google's services themselves. Report those to Google.
- Bugs in OpenCode. Report those to OpenCode.
- Your `agy` setting for Tool Permission. If it is not `strict`, `agy` can act without asking, which is
  [documented](./README.md#requirements) and noted in the conversation.
- Account enforcement by Google. The plugin is built to stay within Google's written terms (see the README), but it
  cannot make enforcement impossible.

---

## What the plugin does on your machine

- **Child processes.** It spawns the locally installed `agy acp --stdio --process-per-session` as the current user, one
  per active conversation (at most 4 by default), with a scrubbed environment for OAuth sign-in. Like other providers,
  it also refreshes its model list when OpenCode starts and the cached list is older than 6 hours: `agy` only reports
  its models when a session opens, so the plugin opens one in the folder OpenCode was started in, sends no prompt, and
  closes it again. Opening OpenCode in a folder can therefore start `agy` there even before you use Antigravity.
- **One loopback listener.** The `oc` MCP relay binds an ephemeral port on `127.0.0.1` only, after the first
  Antigravity turn, and requires a bearer token of the conversation's own, derived from a random secret that never
  leaves the plugin, so one conversation's token cannot reach another's tools. It closes on plugin cleanup.
- **No credentials.** It never reads `agy`'s credential store or OAuth tokens and never calls Google endpoints. `agy`
  signs in and talks to Google itself.
- **Prompt boundary.** Only the latest user message (or a plain-text handoff) is sent to `agy`. OpenCode's system
  prompt, tool schemas and internal control text (`tools.opencode.*`, `session_move`) are stripped.
- **Permissions.** Every edit or command `agy` wants to run is decided by OpenCode's permission rules, with
  `external_directory` asked first for folders outside the project, as OpenCode's own tools do. Commands are split into
  their subcommands with OpenCode's own shell scanner (vendored unchanged), so each part is checked against your
  `shell` rules exactly as OpenCode's shell tool checks it. `agy` only gets one-time decisions. `agy`'s web search
  sends no permission request, so it is not covered.
- **Edit previews.** When `agy` asks to change a file, the plugin reads that file (read-only, up to 1 MB) to show
  the change in OpenCode's permission request. It never writes files; `agy` makes the change once you allow it.
- **Local files.** Plugin state lives in OpenCode's plugin storage. A display-only status file
  (`~/.local/state/opencode/antigravity.json`, or under `XDG_STATE_HOME`) holds a plan tier and a paused flag, never credentials or identity.

These guarantees are rules R1 to R10 in [CONTRIBUTING.md](./CONTRIBUTING.md#rules-every-change-must-keep), and most are
pinned by tests so that a change breaking one fails CI.
