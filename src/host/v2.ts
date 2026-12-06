import type { Plugin } from "@opencode/plugin"
import type { MemoryHost } from "./types.js"
import { normalizeV2Messages } from "../lib/transcript-v2.js"
import { openDb, getRawV2Messages } from "../lib/db.js"
import type { ContextInfo } from "../lib/context.js"
import type { ToolSpec } from "../tools/spec.js"
import { toJsonSchema } from "../tools/spec.js"
import { DISTILL_SYSTEM } from "../lib/distill.js"

/**
 * Hidden agent every distillation child runs as. Its system prompt REPLACES
 * the default coding-agent prompt and it may use no tools at all.
 *
 * Why: a child running the default `build` agent treated the transcript as
 * instructions — it answered the question quoted in it, and once ran 37 tool
 * calls in the user's repo, rebuilt it and committed to git (2.4.5, observed
 * in the isolated smoke test). Appending the distiller prompt as an
 * instruction entry or a system part did not stop it. A distiller only ever
 * needs to read the prompt and write text.
 */
export const DISTILLER_AGENT = "opencode-memory-distiller"

/**
 * MemoryHost adapter for the OpenCode 2.x plugin API (@opencode/plugin).
 *
 * Only TYPES are imported from @opencode/plugin: `Plugin.define` is an
 * identity function, so nothing from the 2.x SDK is needed at runtime and
 * the plugin loads without it installed.
 */

type Ctx = Plugin.Context

/** Model limits rarely change; re-read the model list at most this often */
const MODEL_LIMIT_TTL_MS = 5 * 60_000

export interface V2Host extends MemoryHost {
  /** Context window of a model, or 0 when unknown */
  contextLimitFor(ref: { providerID: string; id: string }): Promise<number>
  /**
   * Extra system prompt for one of our distillation children, when a caller
   * asked for one other than the distiller agent's own (read by the `context`
   * hook in v2-plugin.ts, which also strips all tools from these sessions)
   */
  systemFor(sessionID: string): string | undefined
  /** Whether a session is one of our distillation children */
  isDistillerSession(sessionID: string): boolean
}

/** Register the hidden, tool-less distiller agent (call once in setup) */
export async function registerDistillerAgent(ctx: Ctx): Promise<void> {
  await ctx.agent.transform((editor) => {
    editor.update(DISTILLER_AGENT, (agent: any) => {
      agent.description = "opencode-memory: distills session transcripts into wiki pages (internal)"
      agent.mode = "subagent"
      agent.hidden = true
      agent.system = DISTILL_SYSTEM
      agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
    })
  })
}

export function createV2Host(ctx: Ctx): V2Host {
  /** Distillation child session ID -> its system prompt */
  const childSystems = new Map<string, string>()
  const children = new Set<string>()
  let limits: Map<string, number> | null = null
  let limitsAt = 0

  /** Context window of a model, or 0 when unknown */
  async function contextLimitFor(ref: { providerID: string; id: string }): Promise<number> {
    try {
      if (!limits || Date.now() - limitsAt > MODEL_LIMIT_TTL_MS) {
        const out: any = await ctx.model.list()
        const models: any[] = Array.isArray(out) ? out : (out?.data ?? [])
        const next = new Map<string, number>()
        for (const m of models) {
          const context = m?.limit?.context
          if (typeof context !== "number") continue
          // A model ref's `id` may be either the catalog ID or the provider's
          // own model ID — index both so either form resolves
          for (const id of [m.id, m.modelID]) {
            if (typeof id === "string") next.set(`${m.providerID}/${id}`, context)
          }
        }
        limits = next
        limitsAt = Date.now()
      }
      return limits.get(`${ref.providerID}/${ref.id}`) ?? 0
    } catch {
      return 0
    }
  }

  /**
   * A session's FULL history. The plugin API's session.context returns only
   * what the model still sees — after a compaction that is the summary plus
   * newer turns — so the janitor would silently lose everything between its
   * last harvest and the compaction. The database keeps every message (this
   * was verified against 2.4.5); session.context is only the fallback.
   */
  async function readHistory(sessionID: string): Promise<any[] | null> {
    const db = await openDb()
    if (db) {
      try {
        const messages = getRawV2Messages(db, sessionID)
        if (messages.length > 0) return messages
      } finally {
        try {
          db.close()
        } catch {}
      }
    }
    return readMessages(sessionID)
  }

  /** What the model currently sees in a session (post-compaction context) */
  async function readMessages(sessionID: string): Promise<any[] | null> {
    try {
      const messages = await ctx.session.context({ sessionID })
      return Array.isArray(messages) ? [...messages] : null
    } catch {
      return null
    }
  }

  return {
    contextLimitFor,

    systemFor(sessionID) {
      const system = childSystems.get(sessionID)
      return system && system !== DISTILL_SYSTEM ? system : undefined
    },

    isDistillerSession(sessionID) {
      return children.has(sessionID)
    },

    async getSession(sessionID) {
      try {
        const session: any = await ctx.session.get({ sessionID })
        if (!session) return null
        return { id: session.id ?? sessionID, parentID: session.parentID ?? undefined }
      } catch {
        return null
      }
    },

    async getMessages(sessionID) {
      const messages = await readHistory(sessionID)
      return messages ? normalizeV2Messages(messages) : null
    },

    async getContextUsage(sessionID) {
      const messages = await readHistory(sessionID)
      if (!messages) return null
      return contextUsageFromV2(messages, contextLimitFor)
    },

    async createChildSession(opts) {
      try {
        // NO parentID. In 2.x a session with a parent is a subagent: when it
        // finishes, its last reply is posted into the parent as a
        // <background-result> message, which starts a new turn in the USER'S
        // session (verified live on 2.4.5). 1.x used parentID only to keep
        // the child out of the session list; archiving does that here, and
        // the janitor/bootstrap skip it through state.pluginSessions.
        const child: any = await ctx.session.create({ title: opts.title, agent: DISTILLER_AGENT })
        const id = typeof child?.id === "string" ? child.id : null
        if (id) {
          children.add(id)
          try {
            await ctx.session.update({ sessionID: id, archived: true })
          } catch {}
        }
        return id
      } catch {
        return null
      }
    },

    async promptSession(sessionID, system, text) {
      try {
        // 2.x prompts carry no per-call system field (1.x had one). The
        // distiller agent carries DISTILL_SYSTEM; any other system prompt is
        // added by the `context` hook for this session's requests.
        childSystems.set(sessionID, system)
        // prompt() returns once the message is admitted, not when answered
        const admitted: any = await ctx.session.prompt({ sessionID, text })
        await ctx.session.wait({ sessionID })
        const messages = await readMessages(sessionID)
        if (!messages) return null
        return replyAfter(messages, admitted?.id)
      } catch {
        return null
      }
    },

    async abortSession(sessionID) {
      try {
        await ctx.session.interrupt({ sessionID, resume: false })
      } catch {}
    },
  }
}

/**
 * Text of the last assistant message after the given user message — the
 * same "final answer" the 1.x prompt call returned. Null when it has no text.
 */
export function replyAfter(messages: any[], userMessageID: string | undefined): string | null {
  let start = 0
  if (userMessageID) {
    const idx = messages.findIndex((m) => m?.id === userMessageID)
    if (idx < 0) return null
    start = idx + 1
  }
  const assistants = messages.slice(start).filter((m) => m?.type === "assistant")
  const last = assistants[assistants.length - 1]
  if (!last) return null
  const texts = (last.content ?? [])
    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text)
  return texts.length > 0 ? texts.join("\n") : null
}

/**
 * Context usage from 2.x messages: the last assistant message that produced
 * output carries the current context size, exactly as in 1.x.
 */
export async function contextUsageFromV2(
  messages: any[],
  limitFor: (ref: { providerID: string; id: string }) => Promise<number>
): Promise<ContextInfo | null> {
  const last = [...messages].reverse().find((m) => m?.type === "assistant" && (m.tokens?.output ?? 0) > 0)
  if (!last) return null
  const t = last.tokens
  const total = (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
  const providerID = last.model?.providerID ?? "unknown"
  const modelID = last.model?.id ?? "unknown"
  const contextLimit = providerID !== "unknown" ? await limitFor({ providerID, id: modelID }) : 0
  return {
    tokens: {
      input: t.input ?? 0,
      output: t.output ?? 0,
      reasoning: t.reasoning ?? 0,
      cacheRead: t.cache?.read ?? 0,
      cacheWrite: t.cache?.write ?? 0,
      total,
    },
    model: { id: modelID, providerID, contextLimit },
    percentage: contextLimit > 0 ? Math.round((total / contextLimit) * 100) : 0,
  }
}

/** Register host-neutral tool specs with the 2.x tool registry */
export async function registerV2Tools(ctx: Ctx, specs: ToolSpec[]): Promise<void> {
  await ctx.tool.transform((editor) => {
    for (const spec of specs) {
      editor.add({
        name: spec.name,
        description: spec.description,
        input: toJsonSchema(spec.args) as any,
        // Direct tools, not Code Mode catalog entries: the injected index
        // tells the model to call memory_recall by name
        options: { codemode: false },
        execute: async (input: any, context: any) => ({
          content: await spec.execute(input ?? {}, { sessionID: String(context?.sessionID ?? "") }),
        }),
      })
    }
  })
}
