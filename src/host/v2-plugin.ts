import type { Plugin } from "@opencode/plugin"
import { createContextUsageTool } from "../tools/context-usage.js"
import { createMemoryRecallTool } from "../tools/memory-recall.js"
import { createMemoryWriteTool } from "../tools/memory-write.js"
import { createMemoryBootstrapTool } from "../tools/memory-bootstrap.js"
import { createMemoryConsolidateTool } from "../tools/memory-consolidate.js"
import { createMemoryStatusTool } from "../tools/memory-status.js"
import { createMemoryPruneTool } from "../tools/memory-prune.js"
import { createInjector } from "../hooks/inject.js"
import { createJanitorHook } from "../hooks/janitor.js"
import { COMPACTION_NOTE } from "../hooks/compaction.js"
import { setWikiDirOption } from "../lib/wiki.js"
import { createV2Host, registerV2Tools } from "./v2.js"

/**
 * OpenCode 2.x entry point (`setup()` of the default export). Registers the
 * same tools, injection, compaction note and idle janitor as the 1.x entry,
 * through the 2.x domains. Returns the cleanup that stops the event stream.
 */
export async function setupV2(ctx: Plugin.Context): Promise<() => void> {
  setWikiDirOption((ctx.options as Record<string, unknown> | undefined)?.["wikiDir"])
  const directory = ctx.location.directory
  const host = createV2Host(ctx)
  const inject = createInjector(directory)
  const onIdle = createJanitorHook(host, directory)

  await registerV2Tools(ctx, [
    createContextUsageTool(host),
    createMemoryRecallTool(),
    createMemoryWriteTool(),
    createMemoryBootstrapTool(host),
    createMemoryConsolidateTool(host, directory),
    createMemoryStatusTool(directory),
    createMemoryPruneTool(),
  ])

  // TOC + recall rule + project overview, on every agent-loop request
  await ctx.session.hook("context", async (event) => {
    try {
      const contextTokens = await host.contextLimitFor(event.model)
      const existing = event.system.map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      for (const text of inject(contextTokens, existing)) {
        event.system.push({ type: "text", text } as any)
      }
    } catch {
      // Never block the host application
    }
  })

  // Rare last-ditch capture if compaction ever fires
  await ctx.session.hook("compaction", (event) => {
    event.system.push({ type: "text", text: COMPACTION_NOTE } as any)
  })

  // Background janitor: harvest transcript deltas on session.idle
  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.idle"], signal: controller.signal })) {
        const sessionID = (event as any)?.data?.sessionID
        // Not awaited: a long harvest must not hold up later idle events
        if (typeof sessionID === "string") void onIdle(sessionID).catch(() => {})
      }
    } catch {
      // Stream closed (plugin unload) — nothing to clean up
    }
  })()

  return () => controller.abort()
}
