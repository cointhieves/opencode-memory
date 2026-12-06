import type { Plugin } from "@opencode/plugin"
import type { MemoryHost } from "./types.js"
import type { TranscriptMessage } from "../lib/transcript.js"
import type { ContextInfo } from "../lib/context.js"
import type { ToolSpec } from "../tools/spec.js"
import { toJsonSchema } from "../tools/spec.js"

/**
 * MemoryHost adapter for the OpenCode 2.x plugin API (@opencode/plugin).
 *
 * Only TYPES are imported from @opencode/plugin: `Plugin.define` is an
 * identity function, so nothing from the 2.x SDK is needed at runtime and
 * the plugin loads without it installed.
 */

type Ctx = Plugin.Context

/** Instruction-entry key that carries the distiller's system prompt */
const DISTILL_INSTRUCTIONS_KEY = "opencode-memory-distiller"

/** Model limits rarely change; re-read the model list at most this often */
const MODEL_LIMIT_TTL_MS = 5 * 60_000

export function createV2Host(ctx: Ctx): MemoryHost & { contextLimitFor(ref: { providerID: string; id: string }): Promise<number> } {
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
      const messages = await readMessages(sessionID)
      return messages ? normalizeV2Messages(messages) : null
    },

    async getContextUsage(sessionID) {
      const messages = await readMessages(sessionID)
      if (!messages) return null
      return contextUsageFromV2(messages, contextLimitFor)
    },

    async createChildSession(opts) {
      try {
        const child: any = await ctx.session.create({
          parentID: opts.parentID ?? null,
          title: opts.title,
        })
        return typeof child?.id === "string" ? child.id : null
      } catch {
        return null
      }
    },

    async promptSession(sessionID, system, text) {
      try {
        // 2.x prompts carry no per-call system field. A keyed instruction
        // entry renders in the session's instructions instead; re-putting the
        // same value on follow-up prompts is a no-op.
        await ctx.session.instructions.entry.put({ sessionID, key: DISTILL_INSTRUCTIONS_KEY, value: system })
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
 * Convert 2.x session messages into the transcript shape the distiller reads
 * (the 1.x `{ info, parts }` form). User and assistant turns map directly;
 * shell commands become tool lines, compaction summaries become assistant
 * text, and everything else is kept as a content-less entry so the janitor
 * cursor can still point at it.
 */
export function normalizeV2Messages(messages: any[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  for (const m of messages) {
    const id = typeof m?.id === "string" ? m.id : undefined
    switch (m?.type) {
      case "user":
      case "synthetic":
        out.push({ info: { id, role: "user" }, parts: [{ type: "text", text: String(m.text ?? "") }] })
        break
      case "assistant": {
        const parts: TranscriptMessage["parts"] = []
        for (const c of m.content ?? []) {
          if (c?.type === "text") parts.push({ type: "text", text: String(c.text ?? "") })
          else if (c?.type === "tool") parts.push({ type: "tool", tool: c.name, state: { title: toolTitle(c.state) } })
        }
        out.push({ info: { id, role: "assistant" }, parts })
        break
      }
      case "shell":
        out.push({
          info: { id, role: "user" },
          parts: [{ type: "tool", tool: "shell", state: { title: String(m.command ?? "") } }],
        })
        break
      case "compaction":
        out.push({
          info: { id, role: "assistant" },
          parts: m.status === "completed" && m.summary ? [{ type: "text", text: String(m.summary) }] : [],
        })
        break
      default:
        out.push({ info: { id, role: String(m?.type ?? "other") }, parts: [] })
    }
  }
  return out
}

/** One-line summary of a tool call, like the `title` 1.x tool parts carried */
function toolTitle(state: any): string | undefined {
  const input = state?.input
  if (!input || typeof input !== "object") return undefined
  for (const key of ["description", "command", "filePath", "path", "pattern", "url", "query", "page"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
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
