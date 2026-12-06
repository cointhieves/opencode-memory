import type { TranscriptMessage } from "../lib/transcript.js"
import type { ContextInfo } from "../lib/context.js"

/**
 * Everything the memory core needs from the OpenCode host, independent of
 * which plugin API generation (OpenCode 1.x or 2.x) is loading the plugin.
 *
 * lib/, hooks/ and tools/ depend only on this interface; each host generation
 * has one adapter in src/host/ that maps it onto that generation's client.
 * Every method degrades to null/no-op instead of throwing — plugin failures
 * must never block the host application.
 */
export interface MemoryHost {
  /** Session metadata; null when the session cannot be read */
  getSession(sessionID: string): Promise<{ id: string; parentID?: string } | null>

  /** Full session history, normalized to the transcript message shape */
  getMessages(sessionID: string): Promise<TranscriptMessage[] | null>

  /** Current context size and the model's context limit */
  getContextUsage(sessionID: string): Promise<ContextInfo | null>

  /**
   * Create a child session for out-of-band LLM work (distillation).
   * Returns the child's ID, or null when it could not be created.
   */
  createChildSession(opts: { parentID?: string; title: string }): Promise<string | null>

  /**
   * Send one prompt to a session with a system prompt and return the reply's
   * concatenated text, or null for an empty or failed reply. Never times out
   * by itself — callers race it against their own timer.
   */
  promptSession(sessionID: string, system: string, text: string): Promise<string | null>

  /** Stop a session that is still generating (best effort) */
  abortSession(sessionID: string): Promise<void>
}
