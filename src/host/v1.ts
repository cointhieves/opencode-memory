import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import type { MemoryHost } from "./types.js"
import type { TranscriptMessage } from "../lib/transcript.js"
import { getContextUsage } from "../lib/context.js"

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
            system,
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
