# How it behaves in OpenCode

## Models

Antigravity's models appear under the Antigravity provider; thinking levels appear as model variants. The list follows
what your account offers and refreshes on its own (after 6 hours, when a model is missing, and after config edits),
without a restart.

## Permissions

When `agy` asks before an action, the plugin asks OpenCode with OpenCode's own action names:

| `agy` action | OpenCode action |
|---|---|
| File changes | `edit` |
| Commands | `shell` (the exact command) |
| Reads | `read` |
| Searches | `grep` |
| Fetches | `webfetch` |
| A file or command folder outside the project | `external_directory` first (for the folder), then the action |

Your `permission` rules and saved approvals therefore apply to `agy` exactly as to OpenCode's own tools. `agy` only ever
gets a one-time decision and never runs in an auto-approve mode. This covers only what `agy` asks about, which is why
Tool Permission must be `strict`.

When `agy` asks to edit or write a file, the request shows the change before you decide: as a diff in the TUI, and as
the path with the old and new text in the desktop app. If the change cannot be worked out exactly (the text it replaces
is missing or appears more than once), the request shows the file only. Every request shows what it is about (the
command, path, pattern or URL) and, once OpenCode has stored `agy`'s tool call, appears on that tool's row.

`agy`'s web search is the exception: `agy` does not ask before searching, so no rule applies to it.

## Agents, steering and background work

- **Plan agent.** Switching to OpenCode's `plan` agent runs `agy` in its plan mode.
- **Steering.** A message you send while `agy` works is delivered the way OpenCode delivers steering: when `agy` next
  hands work to an OpenCode tool, your message joins its running turn (`agy` takes it into account at its next step);
  otherwise it is sent as soon as the turn ends. Only messages you typed are passed on.
- **Background work.** When something `agy` started in the background finishes (an OpenCode subagent, a long Code Mode
  script), OpenCode would wake the conversation on its own; the plugin sends `agy` nothing then and shows a short note.
  The result goes to `agy` with your next message, or straight into its turn if it is still working.
- **Task lists.** When `agy` tracks a multi-step task, its steps appear in OpenCode's own todo list (turn on
  `experimental.todo` in your OpenCode config to see it).
- **Questions.** When `agy` asks you something, it appears as OpenCode's own question prompt. Plugin forms do not show
  live in OpenCode 2.4.5 ([D13](../DECISIONS.md#d13-workaround-agys-questions-go-through-opencodes-question-tool)), so if the "Try again?" form after a refused account does not
  appear, reopen the session.

## Context, forks and references

- **Context.** `agy` keeps the conversation's full context in its own session. Esc, a failed turn, switching agents
  and compaction all keep it; only deleting the conversation ends it.
  - Switching to another provider's model and back keeps it too: `agy` gets only the turns it missed, as plain text,
    before your message.
  - A conversation that started on another provider's model gives `agy` the whole history as plain text (capped at
    16,000 characters, newest kept).
  - Reverting the conversation to an earlier message, or moving it to another directory, sets `agy`'s session aside:
    your next message starts a fresh one with the remaining history as plain text, so `agy` never acts on reverted
    turns or in the old directory.
- **Forks.** Forking from the latest message forks `agy`'s session too, so the fork keeps full context. Forking from an
  earlier message starts a fresh `agy` session with the history as plain text.
- **References.** Folders attached as OpenCode references become `agy` workspace roots.

## Other

- **Titles** are the ones `agy` writes for a new conversation, handed to OpenCode when it asks for a title, so no
  other model is asked for one. Renaming a conversation sticks, and switching models later keeps the title.
- **Built-in provider.** If OpenCode ever ships its own provider under the id `antigravity`, that one wins: this
  plugin steps aside and shows one notice.

## Status file for companion plugins

For local companions (usage sidebar, info hub) the plugin writes a small display-only file at
`~/.local/state/opencode/antigravity.json` (`OPENCODE_AGY_STATUS` overrides the path): a format version (`v: 1`), a
timestamp, the plan tier `agy` reported, and whether requests are paused. No credentials, account identity or error
text.
