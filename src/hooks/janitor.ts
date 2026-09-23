import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { getContextUsage } from "../lib/context.js"
import { buildTranscriptChunks } from "../lib/transcript.js"
import { distillTranscript } from "../lib/distill.js"
import { readState, writeState } from "../lib/state.js"
import { maybeCommit } from "../lib/git.js"
import { isJobRunning } from "../lib/job-runner.js"

/** Minimum time between harvests of the same session */
const HARVEST_MIN_INTERVAL_MS = 30 * 60_000
/** Minimum token growth since last harvest before another one runs */
const HARVEST_MIN_TOKEN_GROWTH = 5_000
/** Transcripts shorter than this contain nothing worth distilling */
const MIN_TRANSCRIPT_CHARS = 500

/**
 * Background knowledge harvester. Listens for session.idle and distills the
 * transcript delta (since the last harvest cursor) into wiki pages using a
 * child session — the user's live context is never touched and never grows.
 *
 * This replaces v1's in-session save nagging entirely: capture happens at
 * natural pauses, out-of-band, debounced by time AND token growth so that
 * however often session.idle fires, harvesting stays rare and cheap.
 */
export function createJanitorHook(client: PluginInput["client"], directory: string): Hooks["event"] {
  // Sessions currently being harvested — prevents overlapping runs
  const inFlight = new Set<string>()
  // Child sessions created by distillation this process — never harvest these
  const ownSessions = new Set<string>()

  return async ({ event }) => {
    if (event.type !== "session.idle") return
    // Pause while any background memory job (bootstrap, consolidate) is
    // active — all drive distillation children; competing would race merges
    if (isJobRunning()) return
    const sessionID = (event as any).properties?.sessionID
    if (typeof sessionID !== "string" || inFlight.has(sessionID) || ownSessions.has(sessionID)) return

    inFlight.add(sessionID)
    try {
      const state = readState()
      if (state.pluginSessions.includes(sessionID)) return

      // Skip sub-sessions (Task subagents, our own distillation children)
      try {
        const { data: session } = await client.session.get({ path: { id: sessionID } })
        if (!session || (session as any).parentID) return
      } catch {
        return
      }

      // Debounce: time AND token growth
      const cursor = state.cursors[sessionID] ?? { lastTokens: 0, lastHarvest: 0 }
      if (Date.now() - cursor.lastHarvest < HARVEST_MIN_INTERVAL_MS) return

      const usage = await getContextUsage(client, sessionID)
      if (!usage) return
      if (tokenGrowth(usage.tokens.total, cursor.lastTokens) < HARVEST_MIN_TOKEN_GROWTH) return

      // Build the transcript delta since the last harvest. A long delta is
      // split into chunks rather than having its oldest part dropped — the
      // cursor moves past whatever is harvested, so dropped content would
      // never be seen again.
      const { data: messages } = await client.session.messages({ path: { id: sessionID } })
      if (!messages) return
      const chunks = buildTranscriptChunks(messages as any, cursor.lastMessageID)
      const totalChars = chunks.reduce((sum, c) => sum + c.text.length, 0)
      if (totalChars < MIN_TRANSCRIPT_CHARS) return

      let harvestedTo: string | undefined
      let completed = 0
      const written: string[] = []
      for (const chunk of chunks) {
        // A bootstrap/consolidate job started meanwhile — yield to it
        if (isJobRunning()) break

        const report = await distillTranscript(client, {
          transcript: chunk.text,
          directory,
          parentSessionID: sessionID,
          sourceSessionID: sessionID,
          onPluginSession: (id) => {
            ownSessions.add(id)
            const s = readState()
            s.pluginSessions.push(id)
            writeState(s)
          },
        })

        // Stop at the first chunk that failed or had every page rejected —
        // it still holds uncaptured knowledge and must be retried next time,
        // so the cursor must not move past it.
        const allRejected = report != null && report.written.length === 0 && report.skipped.length > 0
        if (!report || allRejected) break

        completed++
        written.push(...report.written)
        harvestedTo = chunk.lastMessageID ?? harvestedTo
      }

      if (completed > 0) {
        const s = readState()
        const finished = completed === chunks.length
        s.cursors[sessionID] = {
          lastMessageID: harvestedTo ?? cursor.lastMessageID,
          // Only a complete harvest resets the debounce; after a partial one
          // the remaining chunks are retried at the next idle.
          lastTokens: finished ? usage.tokens.total : cursor.lastTokens,
          lastHarvest: finished ? Date.now() : cursor.lastHarvest,
        }
        writeState(s)

        if (written.length > 0) {
          maybeCommit(`memory: janitor harvest (${[...new Set(written)].join(", ")})`)
        }
      }
    } catch {
      // Never block the host application
    } finally {
      inFlight.delete(sessionID)
    }
  }
}

/**
 * Token growth since the last harvest. The token figure is the size of the
 * CURRENT context, not a running total, so it shrinks when a session is
 * compacted. A plain subtraction then goes negative and harvesting stalls
 * until the context regrows past its pre-compaction peak — possibly never.
 * A shrink therefore counts as a fresh start: growth is measured from zero.
 */
export function tokenGrowth(currentTokens: number, lastTokens: number): number {
  return currentTokens >= lastTokens ? currentTokens - lastTokens : currentTokens
}
