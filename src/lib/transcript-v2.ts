import type { TranscriptMessage } from "./transcript.js"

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
