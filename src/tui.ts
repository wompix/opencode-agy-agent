import { Plugin } from "@opencode/plugin/tui"
import { runConflictCheck } from "./conflict.js"
import { ACP_PROVIDER_ID } from "./prompt/history.js"

/**
 * One job: if OpenCode provides its own Antigravity provider, say so once.
 *
 * It only reads the provider list and shows OpenCode's native toast. It cannot
 * change which provider is used: that decision is made in the server part,
 * which steps aside when the id is already taken by something that is not this
 * plugin. A failure here is swallowed and never affects the TUI.
 */
export default Plugin.define({
  id: "opencode-agy-agent.tui",
  setup(context) {
    const [flag, update] = context.storage.store<{ notified?: boolean }>("conflict-notice", { initial: {} })

    const check = () =>
      runConflictCheck({
        providerID: ACP_PROVIDER_ID,
        list: async () => {
          const location = context.location ?? context.data.location.default()
          await context.data.location.provider.sync(location)
          return context.data.location.provider.list(location)
        },
        alreadyNotified: () => flag.notified === true,
        markNotified: () =>
          update((draft) => {
            draft.notified = true
          }),
        toast: (toast) => context.ui.toast.show(toast),
      })

    void check()
    const stop = context.data.on("provider.updated", () => void check())
    return () => stop()
  },
})
