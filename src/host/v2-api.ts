/**
 * The subset of the OpenCode 2.x plugin context this plugin uses, declared
 * locally instead of depending on @opencode/plugin.
 *
 * Why local: @opencode/plugin@2.4.5 was only ever needed for these types,
 * but installing it pulls in npm's own tooling (tar, cross-spawn, glob,
 * minimatch) with 23 open security advisories, onto every machine that
 * builds the plugin. The plugin never loads that package at runtime.
 *
 * Shapes are copied from @opencode/plugin 2.4.5 (dist/promise/*.d.ts) and
 * @opencode/client 2.4.5 (dist/promise/generated/types.d.ts), narrowed to
 * the fields read here. Behaviour against a real 2.4.5 host is covered by
 * the live-verified tests in test/run.mjs (verbatim database rows). When
 * using another 2.x member, add it here from those .d.ts files — do not
 * guess its shape.
 */

/** Returned by every hook and transform registration */
export interface V2Registration {
  dispose(): Promise<void>
}

/** A text system part (SystemPart from @opencode/ai) */
export interface V2SystemPart {
  type: "text"
  text: string
  [key: string]: unknown
}

export interface V2ModelRef {
  providerID: string
  id: string
  variant?: string
}

/** `context` / `compaction` session hook event (SessionContextHook) */
export interface V2SessionContextEvent {
  readonly sessionID: string
  readonly agent: string
  readonly model: V2ModelRef
  system: V2SystemPart[]
  messages: unknown[]
  tools: Record<string, { description: string; input: unknown }>
  options: Record<string, unknown>
}

/** Tool definition accepted by the tool editor (Tool.Info, JSON Schema input) */
export interface V2ToolInfo {
  name: string
  description: string
  input: Record<string, unknown>
  options?: { namespace?: string; codemode?: boolean }
  execute(input: unknown, context: { sessionID: string; signal?: AbortSignal }): Promise<{ content: string }>
}

/** Agent fields this plugin sets (Agent.Info) */
export interface V2AgentDraft {
  description?: string
  mode?: "subagent" | "primary" | "all"
  hidden?: boolean
  system?: string
  permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>
  [key: string]: unknown
}

/** Plugin context passed to setup() (Plugin.Context), narrowed */
export interface V2Context {
  readonly options: Record<string, unknown>
  readonly location: { readonly directory: string; readonly project?: { readonly id: string } }
  readonly agent: {
    transform(callback: (editor: { update(id: string, update: (agent: V2AgentDraft) => void): void }) => void): Promise<V2Registration>
  }
  readonly tool: {
    transform(callback: (editor: { add(tool: V2ToolInfo): void }) => void): Promise<V2Registration>
  }
  readonly model: {
    /** ModelListOutput: `{ location, data: ModelInfo[] }` */
    list(input?: unknown): Promise<{ data: Array<{ id: string; modelID?: string; providerID: string; limit?: { context?: number } }> }>
  }
  readonly event: {
    subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<{ type: string; data?: { sessionID?: string } }>
  }
  readonly session: {
    hook(name: "context" | "compaction", callback: (event: V2SessionContextEvent) => Promise<void> | void): Promise<V2Registration>
    get(input: { sessionID: string }): Promise<{ id: string; parentID?: string }>
    create(input: { title?: string | null; agent?: string | null; parentID?: string | null }): Promise<{ id: string }>
    update(input: { sessionID: string; title?: string; archived?: boolean }): Promise<void>
    /** Returns the admitted inbox item (SessionInboxUser), not the reply */
    prompt(input: { sessionID: string; text: string }): Promise<{ id: string }>
    wait(input: { sessionID: string }): Promise<void>
    /** Post-compaction context only (SessionMessageInfo[]) */
    context(input: { sessionID: string }): Promise<unknown[]>
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<{ interrupted: boolean }>
  }
}
