# OpenCode's shell scanner, vendored

These files are OpenCode's own code, copied unchanged from OpenCode **v2.4.5** (`packages/core/src/`), MIT licensed
(see [LICENSE](./LICENSE)):

| File here          | OpenCode source                      |
| ------------------ | ------------------------------------ |
| `shell/scan.ts`    | `packages/core/src/shell/scan.ts`    |
| `shell/parse.ts`   | `packages/core/src/shell/parse.ts`   |
| `util/wildcard.ts` | `packages/core/src/util/wildcard.ts` |

`shell/select.ts` is **not** a copy: it holds only the two functions `parse.ts` uses (`name`, `ps`), rewritten without
the OpenCode services the original file needs.

**Why they are here.** OpenCode's shell tool splits a command into its subcommands and checks each against the
person's `shell` rules, and collects every folder the command names for `external_directory`. Plugins cannot reach that
scanner (it is not in `@opencode/plugin` or any published package), and `agy`'s commands must be checked the same way:
checking the whole command line as one string lets `git status; curl … | sh` pass a `git *` allow rule, and
`ls && rm -rf ~` slip past an `rm *` deny rule. Using OpenCode's own code keeps the two checks identical. See
[D22](../../../docs/DECISIONS.md#d22-agys-commands-are-checked-with-opencodes-own-shell-scanner).

**Never edit these files.** `test/vendor/opencode-shell.test.ts` pins their hashes, and compares them with
`references/opencode` when that checkout is present. When the OpenCode version the plugin supports moves, run
`bun run refs`, copy the three files again from the new version, and update the hashes in that test.
