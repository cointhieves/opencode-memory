import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin/tool"
import type { ToolDefinition } from "@opencode-ai/plugin/tool"
import type { MemoryHost } from "./types.js"
import type { ToolSpec } from "../tools/spec.js"
import { DISTILL_SYSTEM, DISTILLER_AGENT, DISTILLER_DESCRIPTION } from "../lib/distill.js"
import type { TranscriptMessage } from "../lib/transcript.js"
import { getContextUsage } from "../lib/context.js"

/**
 * Render a host-neutral ToolSpec as a 1.x tool: zod argument schemas built
 * with `tool.schema`, execute() returning the spec's text unchanged.
 */
export function toV1Tool(spec: ToolSpec): ToolDefinition {
  const args: Record<string, any> = {}
  for (const [name, arg] of Object.entries(spec.args)) {
    let schema: any =
      arg.type === "string"
        ? arg.enum
          ? tool.schema.enum(arg.enum as [string, ...string[]])
          : tool.schema.string()
        : arg.type === "number"
          ? tool.schema.number()
          : tool.schema.boolean()
    if (arg.optional) schema = schema.optional()
    args[name] = schema.describe(arg.description)
  }
  return tool({
    description: spec.description,
    args,
    execute: (callArgs, context) => spec.execute(callArgs as any, { sessionID: context.sessionID }),
  })
}

/** Render every spec, keyed by tool name, for the 1.x `tool` hook */
export function toV1Tools(specs: ToolSpec[]): Record<string, ToolDefinition> {
  return Object.fromEntries(specs.map((spec) => [spec.name, toV1Tool(spec)]))
}

/**
 * Register the hidden, tool-less distiller agent through the 1.x `config`
 * hook. Verified against the 1.18.34 source: `prompt` replaces the provider
 * system prompt (session/llm/request.ts), a `"*": "deny"` permission is
 * merged after the user's own rules and removes every tool from the request
 * (permission `disabled()`), and `hidden` keeps it out of agent pickers.
 */
export function registerV1DistillerAgent(config: any): void {
  if (!config || typeof config !== "object") return
  config.agent = config.agent ?? {}
  config.agent[DISTILLER_AGENT] = {
    ...(config.agent[DISTILLER_AGENT] ?? {}),
    description: DISTILLER_DESCRIPTION,
    mode: "subagent",
    hidden: true,
    prompt: DISTILL_SYSTEM,
    permission: { "*": "deny" },
  }
}

/**
 * Adapt a host-neutral session.idle handler to the 1.x `event` hook, which
 * receives every bus event with the session ID at `properties.sessionID`.
 */
export function v1IdleEventHook(onIdle: (sessionID: string) => Promise<void>): Hooks["event"] {
  return async ({ event }) => {
    if (event.type !== "session.idle") return
    const sessionID = (event as any).properties?.sessionID
    if (typeof sessionID !== "string") return
    await onIdle(sessionID)
  }
}

/**
 * MemoryHost adapter for the OpenCode 1.x plugin API (@opencode-ai/plugin).
 * Each method is the client call the core used to make directly, moved here
 * unchanged so 1.x behavior is identical to before the host split.
 */
export function createV1Host(client: PluginInput["client"]): MemoryHost {
  return {
    async getSession(sessionID) {
      try {
        const { data: session } = await client.session.get({ path: { id: sessionID } })
        if (!session) return null
        return { id: (session as any).id ?? sessionID, parentID: (session as any).parentID }
      } catch {
        return null
      }
    },

    async getMessages(sessionID) {
      try {
        const { data: messages } = await client.session.messages({ path: { id: sessionID } })
        return messages ? (messages as unknown as TranscriptMessage[]) : null
      } catch {
        return null
      }
    },

    getContextUsage(sessionID) {
      return getContextUsage(client, sessionID)
    },

    async createChildSession(opts) {
      try {
        // parentID makes it a sub-session (not shown in the main session list)
        const { data: child } = await client.session.create({
          body: {
            parentID: opts.parentID,
            title: opts.title,
          },
        })
        return child?.id ?? null
      } catch {
        return null
      }
    },

    async promptSession(sessionID, system, text) {
      try {
        const result = await client.session.prompt({
          path: { id: sessionID },
          body: {
            // Run as the tool-less distiller agent. Its own prompt already is
            // DISTILL_SYSTEM; only a different system prompt is sent on top.
            agent: DISTILLER_AGENT,
            ...(system !== DISTILL_SYSTEM ? { system } : {}),
            parts: [{ type: "text", text }],
          },
        })
        if (!result || !("data" in result) || !result.data) return null

        const parts = (result.data as any).parts ?? []
        const texts = parts
          .filter((p: any) => p.type === "text" && typeof p.text === "string")
          .map((p: any) => p.text)
        return texts.length > 0 ? texts.join("\n") : null
      } catch {
        return null
      }
    },

    async abortSession(sessionID) {
      try {
        await client.session.abort({ path: { id: sessionID } })
      } catch {}
    },
  }
}
