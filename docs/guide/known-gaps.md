# Known upstream gaps

- **Sign-in through `/connect` is not possible.** A command sign-in method runs without a terminal, and
  `agy acp --login` needs one to paste the authorization code; OpenCode would also store the command's output as a
  credential. Sign in once in a terminal instead.
- **Thinking is a summary, and only when there is enough of it.** `agy` sends the providers' thinking *summaries*, not
  the full thinking, and the plugin shows them as OpenCode reasoning. Easy prompts and low effort often show none even
  though the model thought. Claude turns report 0 reasoning tokens, with the thinking counted as output. Details and
  how this was checked: [FACTS.md F11](../FACTS.md). To see what `agy` sends on your machine, search OpenCode's
  log for `first ACP update of this kind`.
- **No quota readout over ACP** ([antigravity-cli#1045](https://github.com/google-antigravity/antigravity-cli/issues/1045)).
- **Orchestrator planner/executor are not selectable over ACP**
  ([#2063](https://github.com/google-antigravity/antigravity-cli/issues/2063),
  [#1790](https://github.com/google-antigravity/antigravity-cli/issues/1790)); thinking levels disappear for
  orchestrator models ([#1779](https://github.com/google-antigravity/antigravity-cli/issues/1779)) and the plugin hides
  the invalid variants.
- **Costs, context limits, family and release date** are not reported by `agy`; each model takes them from its
  maker's own OpenCode definition of the same model (`google` for Gemini, `anthropic` for Claude), the models.dev data
  OpenCode builds those providers from. Orchestrator models have no such definition: default limits, unknown rates.
  Rates are display-only: turns spend plan quota.
- **`agy` edits files itself, outside OpenCode.** OpenCode's formatters run only on edits made through OpenCode's own
  tools, so `agy`'s edits are not formatted by them. In the conversation an `agy` edit card shows only the file path,
  because OpenCode keeps no diff for an edit it did not run; the full diff is shown in the permission request instead,
  before you allow the edit. ACP lets an agent read and write files and run commands through the client instead, but `agy` 1.5.25
  ignores that when offered ([FACTS.md F13, F27](../FACTS.md)). Revert is not affected: OpenCode snapshots the whole
  working tree at each step.
- **`agy`'s web search is not asked about.** `agy` 1.5.25 searches the web without sending a permission request, so
  OpenCode's `websearch` rules cannot apply to it ([FACTS.md F29](../FACTS.md)).
- **The shell `agy` runs commands in is assumed, not reported.** `agy`'s commands are checked with OpenCode's own
  shell scanner, which needs to know the shell's syntax; ACP does not say which shell `agy` uses, so the plugin
  assumes your `$SHELL` (PowerShell on Windows)
  ([D22](../DECISIONS.md#d22-agys-commands-are-checked-with-opencodes-own-shell-scanner)).
- **Text and images only.** PDFs, audio and video do not reach the model over ACP, so the models do not offer them as
  attachments.
- **Only text is shown from `agy`'s messages and thinking.** A chunk with any other content (an image, say) is not
  shown; the first one is logged by kind and content type only. `plan`, `available_commands_update` and
  `user_message_chunk` updates are ignored too, and also logged once by name (search OpenCode's log for
  `first ACP update of this kind`).
- **A tool the plugin does not know shows as a generic `acp_<name>` row** unless `agy` gives it a kind of `execute`,
  `read`, `edit` or `fetch`, which picks the matching card. Permissions are not affected.
- **A permission kind with no OpenCode counterpart is asked as `antigravity.<kind>`.** Your `shell`, `edit` and other
  rules do not cover it. OpenCode's default `build` rules allow every action, so it is allowed unless you add a rule
  for `antigravity.*` ([FACTS.md F29](../FACTS.md)).
- **Some of `agy`'s own tools never ask.** `schedule` (timers that make `agy` call the model again by itself) and
  `invoke_subagent` (`agy`'s own subagents) run without a permission request even with Tool Permission `strict`, so
  OpenCode's rules cannot reach them. `agy`'s own hooks can block them; see
  [Recommended: block `agy`'s timers](../../README.md#recommended-block-agys-timers)
  ([FACTS.md F35](../FACTS.md)).
