# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
