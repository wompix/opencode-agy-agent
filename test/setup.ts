// Preloaded before every test file (bunfig.toml). The suite must never start the real `agy`: it would run on the
// contributor's own Google account and could spend their Antigravity quota. Every way the plugin finds `agy` checks
// AGY_BIN first, so pointing it at a script that refuses turns an accidental launch into a failing test that says why,
// never into a request on someone's account. A test that needs a process gives the bridge a fake one.
import fs from "node:fs"
import path from "node:path"

export const NO_REAL_AGY = path.join(import.meta.dir, "helpers", "no-real-agy")

// A checkout can lose the executable bit; without it the launch still fails, just less clearly.
try {
  fs.chmodSync(NO_REAL_AGY, 0o755)
} catch {}

process.env.AGY_BIN = NO_REAL_AGY
