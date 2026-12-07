## What and why

<!-- What does this change, and why? Link the issue if there is one. -->

## Checklist

- [ ] `bun run typecheck`, `bun run check` and `bun test` pass.
- [ ] No rule R1 to R10 is weakened, and no test that pins one was changed to make the change pass.
- [ ] New behavior has a test next to the feature it covers, using the fake `agy` (no test may start the real one;
      `bun test` spends no Antigravity quota and must stay that way).
- [ ] Docs match the change (`README.md`, `docs/guide/`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`), and `CHANGELOG.md` has a line.
- [ ] Anything checked against a real OpenCode or `agy` is recorded in `docs/FACTS.md`.
