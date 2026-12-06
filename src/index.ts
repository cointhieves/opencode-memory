import type { Plugin } from "@opencode/plugin"
import type { PluginInput } from "@opencode-ai/plugin"

/**
 * opencode-memory — wiki-style persistent memory.
 *
 * Always-loaded surface: ONE system-prompt injection (derived TOC + recall
 * rule + matching project overview). Everything else is pulled on demand
 * (memory_recall) or produced out-of-band (janitor, bootstrap) so the live
 * session's context never pays for knowledge capture.
 *
 * Wiki location: ~/wiki (override with OPENCODE_WIKI_DIR, or the `wikiDir`
 * plugin option in opencode.json). Plain markdown + YAML frontmatter;
 * Obsidian-compatible; git optional.
 *
 * ONE default export serves both OpenCode generations (the dual shape from
 * https://opencode.ai/docs/build/plugins/migrate-v1):
 * - OpenCode 2.x calls `setup(ctx)` (the `Plugin.define` shape).
 * - OpenCode 1.x (1.18.29 and newer) calls `server(input, options)`.
 * Each entry dynamically imports its own adapter, so neither generation's
 * SDK has to be installed for the other to load the plugin.
 */
const plugin = {
  id: "opencode-memory",

  async setup(ctx: Plugin.Context) {
    const { setupV2 } = await import("./host/v2-plugin.js")
    return setupV2(ctx)
  },

  async server(input: PluginInput, options?: Record<string, unknown>) {
    const { serverV1 } = await import("./host/v1-plugin.js")
    return serverV1(input, options)
  },
}

export default plugin
