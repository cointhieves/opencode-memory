import type { Hooks, PluginInput } from "@opencode-ai/plugin"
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
import { createV1Host, registerV1DistillerAgent, toV1Tools, v1IdleEventHook } from "./v1.js"

/**
 * OpenCode 1.x entry point (`server()` of the default export).
 *
 * Loaded only by 1.x hosts, through a dynamic import in src/index.ts, so the
 * 1.x SDK (`@opencode-ai/plugin`, imported at runtime by ./v1.ts) is never
 * required when OpenCode 2.x loads the plugin.
 *
 * The second argument carries per-plugin options from opencode.json
 * (`[path, { ... }]` entries).
 */
export async function serverV1(
  { client, directory }: PluginInput,
  options?: Record<string, unknown>
): Promise<Hooks> {
  setHistorySchema("v1")
  setWikiDirOption(options?.["wikiDir"])
  const host = createV1Host(client)
  const inject = createInjector(directory)

  return {
    // Hidden, tool-less agent that distillation children run as
    config: async (config) => {
      registerV1DistillerAgent(config)
    },

    tool: toV1Tools([
      createContextUsageTool(host),
      createMemoryRecallTool(),
      createMemoryWriteTool(),
      createMemoryBootstrapTool(host),
      createMemoryConsolidateTool(host, directory),
      createMemoryStatusTool(directory),
      createMemoryPruneTool(),
    ]),

    // Background janitor: harvest transcript deltas on session.idle
    event: v1IdleEventHook(createJanitorHook(host, directory)),

    // TOC + recall rule + project overview injection
    "experimental.chat.system.transform": async (input, output) => {
      const contextTokens = (input as any)?.model?.limit?.context ?? 0
      output.system.push(...inject(contextTokens, output.system))
    },

    // Rare last-ditch capture if compaction ever fires
    "experimental.session.compacting": async (_input, output) => {
      output.context.push(COMPACTION_NOTE)
    },
  }
}
