# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-07

First public release. It was published by hand from the maintainer's machine, because npm cannot set up trusted
publishing for a package that does not exist yet, so this version has no provenance attestation. Later versions are
published by the release workflow with provenance.

### Added

- Antigravity models as an OpenCode provider, running the unmodified `agy` over its official ACP server
  (`agy acp --stdio --process-per-session`).
- Model picker with thinking levels as variants, refreshed on its own.
- OpenCode permissions for every `agy` action (`edit`, `shell`, `read`, `grep`, `webfetch`), with one-time decisions
  only, and the diff of an edit shown before you allow it. Folders outside the project are asked as
  `external_directory` first, and each prompt names what it is about and shows on its tool's row.
- Plan agent support, steering, forks, references as workspace roots, and context kept across provider switches.
- OpenCode's tools for `agy` through the local `oc` MCP relay.
- Questions from `agy` as OpenCode question prompts.
- `agy`'s task steps in OpenCode's todo list.
- Account-safety rules: only a person's prompts reach `agy`, no automatic retries, a refused account stays paused until
  the person chooses to try again, and no turns spent on titles or compaction.
- A display-only status file for companion plugins.
- Unknown `agy` tools of kind `execute`, `read`, `edit` or `fetch` show with the matching card; the first message or
  thought chunk with non-text content is logged by kind and content type only.
- A clear message when a conversation's folder no longer exists, instead of being told `agy` is not installed.
- Documentation: user guide, architecture notes, decision records and verified facts.

[Unreleased]: https://github.com/wompix/opencode-agy-agent/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/wompix/opencode-agy-agent/releases/tag/v0.1.0
