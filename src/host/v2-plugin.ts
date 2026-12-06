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
import { setHistorySchema } from "../lib/db.js"
import { createV2Host, registerDistillerAgent, registerV2Tools } from "./v2.js"

/**
 * OpenCode 2.x entry point (`setup()` of the default export). Registers the
 * same tools, injection, compaction note and idle janitor as the 1.x entry,
 * through the 2.x domains. Returns the cleanup that stops the event stream.
 */
export async function setupV2(ctx: Plugin.Context): Promise<() => void> {
  // OpenCode 1.18.x bundles a preview of the 2.x plugin runtime and calls
  // setup() as well as server() on the same plugin. Its context has no
  // location/session/tool/event domains, so the 1.x entry does all the work
  // there. Bail out BEFORE touching shared module state: switching the
  // history reader to the 2.x tables broke bootstrap on 1.18.34 (it found
  // 0 sessions), because the 2.x tables don't exist in a 1.x database.
  if (!isFullV2Context(ctx)) return () => {}

  setHistorySchema("v2")
  setWikiDirOption((ctx.options as Record<string, unknown> | undefined)?.["wikiDir"])
  const directory = ctx.location.directory
  const host = createV2Host(ctx)
  const inject = createInjector(directory)
  const onIdle = createJanitorHook(host, directory)

  await registerDistillerAgent(ctx)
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
      // Distillation children: no tools at all (defense in depth on top of
      // the distiller agent's deny-all permissions), plus any system prompt
      // beyond the agent's own
      if (host.isDistillerSession(event.sessionID)) {
        for (const name of Object.keys(event.tools)) delete event.tools[name]
      }
      const childSystem = host.systemFor(event.sessionID)
      if (childSystem && !event.system.some((part: any) => part?.text === childSystem)) {
        event.system.push({ type: "text", text: childSystem } as any)
      }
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

  // Background janitor: harvest transcript deltas whenever a turn ends.
  // 2.4.5 never emits the `session.idle` listed in its event types (verified
  // live: a full turn ends with session.execution.succeeded and nothing else),
  // so the end-of-execution events are the trigger. All three outcomes count,
  // as 1.x session.idle did: a failed or interrupted turn still leaves a
  // transcript worth keeping. session.idle stays in case a later release
  // starts emitting it; the janitor's in-flight guard absorbs duplicates.
  const controller = new AbortController()
  void (async () => {
    try {
      const types = [
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.idle",
      ] as const
      for await (const event of ctx.event.subscribe({ types: [...types], signal: controller.signal })) {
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

/**
 * True only for a real OpenCode 2.x plugin context. The 1.18.x preview
 * runtime passes a context with just options/agent/catalog/command/... and
 * none of the domains below.
 */
export function isFullV2Context(ctx: any): boolean {
  return (
    typeof ctx?.location?.directory === "string" &&
    typeof ctx?.session?.hook === "function" &&
    typeof ctx?.tool?.transform === "function" &&
    typeof ctx?.event?.subscribe === "function"
  )
}
