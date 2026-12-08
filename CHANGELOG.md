# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Conversations on Antigravity take the title `agy` writes for them.** `agy` already generates one for every new
  conversation; OpenCode now gets that title when it asks for one, so no other model is asked, not even a title model
  you set in `agents.title`. If `agy`'s title does not arrive within 20 seconds, your title model runs as before.
  Renames still stick, and switching models later keeps the title.

### Fixed

- **Local titles are the person's words.** When the title model was an Antigravity model, every conversation was titled
  "Here is the first message of the conversation: <message>...", because OpenCode frames the first message before the
  title hook sees it. The frame is now removed.

### Security

- **Relay tools are recognized by name, not by prefix.** A permission request was approved without asking OpenCode
  whenever its tool name started with `mcp_oc_`, which a tool from an MCP server of your own in `agy` named `oc` or
  `oc_<something>` would also match. Only the tools the relay serves the conversation are approved that way now; any
  other is asked through OpenCode's rules like every other `agy` tool.
- **Each conversation has its own relay token.** One conversation's token no longer opens another conversation's tools.
- **An edit is asked for every file it names.** When the file named in `agy`'s own input differs from the location it
  reports, both are asked, so the rule you answer covers the file that is written.
- **A malformed line from `agy` is logged by its length only**, never by its text.
- **`agy`'s commands are checked part by part, with OpenCode's own shell scanner.** A command line was asked as one
  string, so a chained command could pass a narrow allow rule (`git status; curl … | sh` matched `git *`) or slip past
  a deny rule (`ls && rm -rf ~` did not match `rm *`). Each subcommand is now asked, as OpenCode's own shell tool asks,
  and "always allow" saves OpenCode's own pattern for it (`git status *`). A command the scanner cannot analyze is
  refused when you have a `shell` deny rule, as OpenCode does.
- **A command whose text `agy` does not send is refused**, instead of being asked by its title.
- **A request that names no conversation is refused**, instead of running in a shared stand-in session.

## [0.1.0] - 2026-12-07

First release. Use your Antigravity models in OpenCode as a normal provider. The plugin runs Google's own `agy` CLI
through its official Agent Client Protocol server (`agy acp`); `agy` stays the agent and OpenCode stays the interface.

### Added

- **Models:** Antigravity models in OpenCode's model picker, with thinking levels as variants, refreshed on their own.
- **Permissions:** every `agy` action (edit, shell, read, grep, webfetch) is decided by OpenCode's own permission
  rules, with one-time decisions only. The diff of an edit is shown before you allow it, and folders outside the
  project are asked as `external_directory` first.
- **OpenCode features:** the plan agent, steering, forks, references, titles, compaction, and context kept across
  provider switches.
- **Questions and todos:** `agy`'s questions as OpenCode question prompts, and its task steps in OpenCode's todo list.
- **Tools:** OpenCode's tools are reachable by `agy` through a local MCP relay.
- **Account safety:** only prompts a person sends reach `agy`, nothing is retried automatically, a refused account
  stays paused until you choose to try again, and no turns are spent on titles or compaction.
- **Documentation:** user guide, architecture notes, decision records and verified facts.

Requires OpenCode 2.4.5 or later and `agy` 1.5.25 or later.

[Unreleased]: https://github.com/wompix/opencode-agy-agent/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/wompix/opencode-agy-agent/releases/tag/v0.1.0
