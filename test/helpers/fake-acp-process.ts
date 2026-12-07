// One fake `agy acp` conn for the whole suite: recorded state, named knobs, and the bridge's own callbacks.
export const AGY_SESSION_STORAGE_PREFIX = "opencode-agy-agent:session:"

/** The plugin storage key under which a conversation's agy session id is kept. */
export function agySessionStorageKey(sessionID: string): string {
  return `${AGY_SESSION_STORAGE_PREFIX}${sessionID}`
}

interface FakePromptCall {
  readonly sid: string
  readonly prompt: any[]
  readonly state: FakeAcpState
  readonly proc: any
}

type FakePromptBehaviour =
  | "end_turn"
  | "never"
  | "defer"
  | Error
  | ((call: FakePromptCall) => unknown | Promise<unknown>)

export interface FakeAcpProcessOptions {
  /** The id `session/new` returns; a function may vary it per call. */
  readonly sessionId?: string | ((state: FakeAcpState) => string)
  /** What `session/prompt` does: answer, wait for `resolvePrompt`, fail, or run custom code. */
  readonly prompt?: FakePromptBehaviour
  readonly initialize?: (state: FakeAcpState, proc: any) => unknown
  readonly authenticate?: (state: FakeAcpState, proc: any) => unknown
  readonly newSession?: (params: any, state: FakeAcpState, proc: any) => unknown
  readonly resumeSession?: (params: any, state: FakeAcpState, proc: any) => unknown
  readonly forkSession?: (params: any, state: FakeAcpState, proc: any) => unknown
  readonly setModel?: (sid: string, modelId: string, state: FakeAcpState, proc: any) => unknown
  readonly setConfigOption?: (sid: string, id: string, value: string, state: FakeAcpState, proc: any) => unknown
  readonly closeSession?: (sid: string, state: FakeAcpState, proc: any) => unknown
  readonly cancel?: (sid: string, state: FakeAcpState, proc: any) => unknown
  readonly notifyCancel?: (sid: string, state: FakeAcpState, proc: any) => void
  readonly dispose?: (state: FakeAcpState, proc: any) => unknown
  readonly killImmediate?: (state: FakeAcpState, proc: any) => void
  readonly closed?: boolean
  readonly canForkSessions?: boolean
  readonly supportsAdditionalDirectories?: boolean
}

interface FakeAcpState {
  disposed: boolean
  closed: boolean
  prompts: any[][]
  promptSessions: string[]
  setModels: string[]
  configOptions: Array<{ sid: string; id: string; value: string }>
  forks: string[]
  newSessions: number
  sessionParams: any[]
  cancels: string[]
  closedSessions: string[]
  deferred: Array<{ sid: string; prompt: any[]; resolve: (value: any) => void; reject: (error: any) => void }>
  options?: any
}

export function fakeAcpProcess(options: FakeAcpProcessOptions = {}, bridgeOptions?: any) {
  const state: FakeAcpState = {
    options: bridgeOptions,
    disposed: false,
    closed: options.closed ?? false,
    prompts: [],
    promptSessions: [],
    setModels: [],
    configOptions: [],
    forks: [],
    newSessions: 0,
    sessionParams: [],
    cancels: [],
    closedSessions: [],
    deferred: [],
  }

  const proc: any = {
    get disposed() {
      return state.disposed
    },
    set disposed(value: boolean) {
      state.disposed = value
    },
    get isClosed() {
      return state.closed
    },
    set isClosed(value: boolean) {
      state.closed = value
    },
    supportsAdditionalDirectories: options.supportsAdditionalDirectories ?? false,
    canForkSessions: options.canForkSessions ?? true,
    initialize: () => options.initialize?.(state, proc) ?? Promise.resolve({}),
    authenticate: () => options.authenticate?.(state, proc) ?? Promise.resolve({}),
    newSession: async (params: any) => {
      state.newSessions++
      state.sessionParams.push({ method: "new", ...params })
      if (options.newSession) return options.newSession(params, state, proc)
      const id = typeof options.sessionId === "function" ? options.sessionId(state) : options.sessionId
      return { sessionId: id ?? `acp-test-${state.newSessions}` }
    },
    resumeSession: async (params: any) => {
      state.sessionParams.push({ method: "resume", ...params })
      if (options.resumeSession) return options.resumeSession(params, state, proc)
      return { sessionId: params.sessionId }
    },
    forkSession: async (params: any) => {
      state.forks.push(params.sessionId)
      if (options.forkSession) return options.forkSession(params, state, proc)
      return { sessionId: `fork-of-${params.sessionId}` }
    },
    setModel: async (sid: string, modelId: string) => {
      state.setModels.push(modelId)
      return options.setModel?.(sid, modelId, state, proc)
    },
    setConfigOption: async (sid: string, id: string, value: string) => {
      state.configOptions.push({ sid, id, value })
      return options.setConfigOption?.(sid, id, value, state, proc) ?? {}
    },
    closeSession: async (sid: string) => {
      state.closedSessions.push(sid)
      return options.closeSession?.(sid, state, proc)
    },
    notifyCancel: (sid: string) => {
      state.cancels.push(sid)
      options.notifyCancel?.(sid, state, proc)
    },
    cancel: async (sid: string) => {
      state.cancels.push(sid)
      return options.cancel?.(sid, state, proc) ?? true
    },
    prompt: (sid: string, prompt: any[]) => {
      state.prompts.push(prompt)
      state.promptSessions.push(sid)
      const behaviour = options.prompt ?? "end_turn"
      if (behaviour === "never") return new Promise(() => {})
      if (behaviour instanceof Error) return Promise.reject(behaviour)
      if (behaviour === "defer") {
        return new Promise((resolve, reject) => state.deferred.push({ sid, prompt, resolve, reject }))
      }
      if (typeof behaviour === "function") return Promise.resolve().then(() => behaviour({ sid, prompt, state, proc }))
      return Promise.resolve({ stopReason: behaviour })
    },
    dispose: async () => {
      state.disposed = true
      state.closed = true
      await options.dispose?.(state, proc)
    },
    killImmediate: () => {
      state.disposed = true
      state.closed = true
      options.killImmediate?.(state, proc)
    },
    /** The options the bridge passed in, for the callbacks it owns. */
    emitUpdate: (update: any, sid = "sid") => state.options?.onUpdate?.(sid, update),
    requestPermission: (params: any) => state.options?.onPermissionRequest?.(params),
    elicit: (params: any) => state.options?.onElicitation?.(params),
    exit: (code: number | null, signal: NodeJS.Signals | null, tail = "") =>
      state.options?.onExit?.(code, signal, tail),
    resolvePrompt: (value: any = { stopReason: "end_turn" }, index = 0) => state.deferred[index]?.resolve(value),
    rejectPrompt: (error: any, index = 0) => state.deferred[index]?.reject(error),
    _state: state,
  }
  return proc
}
