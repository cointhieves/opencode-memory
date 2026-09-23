/**
 * Build compact, readable transcripts from session messages.
 * Works on the SDK message shape ({ info, parts }) — the DB layer maps its
 * rows into the same shape.
 */

export interface TranscriptMessage {
  info: {
    id?: string
    role?: string
    [key: string]: unknown
  }
  parts: Array<{
    type?: string
    text?: string
    tool?: string
    state?: { title?: string; status?: string; [key: string]: unknown }
    [key: string]: unknown
  }>
}

/** Per-message text cap — long dumps get truncated, the gist survives */
const MESSAGE_CHAR_CAP = 2_000
/** Transcript size per distillation chunk (~15K tokens) */
const TOTAL_CHAR_CAP = 60_000

export interface TranscriptChunk {
  text: string
  /** ID of the last message covered by this chunk (janitor cursor target) */
  lastMessageID?: string
}

/**
 * Render messages into one or more transcript chunks, oldest first, each
 * about `maxChars` long (plus a one-line part header). When sinceMessageID
 * is set, only messages after it are included (janitor cursor semantics).
 * Nothing is dropped: a long session becomes several chunks, each distilled
 * in turn. (The previous single-transcript builder dropped the OLDEST content
 * past the cap — measured on one machine, 13 of 127 sessions exceeded it and
 * the largest lost ~95%.)
 */
export function buildTranscriptChunks(
  messages: TranscriptMessage[],
  sinceMessageID?: string,
  maxChars: number = TOTAL_CHAR_CAP
): TranscriptChunk[] {
  const chunks: TranscriptChunk[] = []
  let texts: string[] = []
  let size = 0
  let lastID: string | undefined

  const flush = () => {
    if (texts.length > 0) chunks.push({ text: texts.join("\n\n"), lastMessageID: lastID })
    texts = []
    size = 0
  }

  for (const entry of renderMessages(messages, sinceMessageID)) {
    if (entry.text != null) {
      // A single message larger than a whole chunk is clipped, not dropped
      const text = truncate(entry.text, maxChars - 20)
      if (texts.length > 0 && size + 2 + text.length > maxChars) flush()
      texts.push(text)
      size += (texts.length > 1 ? 2 : 0) + text.length
    }
    // Content-less messages still advance the cursor of the current chunk
    if (entry.id) lastID = entry.id
  }
  flush()

  // Tell the distiller when it is seeing part of a longer session
  if (chunks.length > 1) {
    chunks.forEach((c, i) => {
      c.text = `(part ${i + 1} of ${chunks.length} of one session — earlier/later parts are distilled separately)\n\n${c.text}`
    })
  }
  return chunks
}

/**
 * Render user/assistant messages after the cursor. Every such message yields
 * an entry (so cursors advance past content-less ones); `text` is null when
 * the message had nothing worth rendering.
 */
function renderMessages(
  messages: TranscriptMessage[],
  sinceMessageID?: string
): Array<{ id?: string; text: string | null }> {
  let startIdx = 0
  if (sinceMessageID) {
    const idx = messages.findIndex((m) => m.info.id === sinceMessageID)
    if (idx >= 0) startIdx = idx + 1
  }

  const out: Array<{ id?: string; text: string | null }> = []
  for (const msg of messages.slice(startIdx)) {
    const role = msg.info.role
    if (role !== "user" && role !== "assistant") continue
    const id = typeof msg.info.id === "string" ? msg.info.id : undefined

    const pieces: string[] = []
    for (const part of msg.parts ?? []) {
      if (part.type === "text" && part.text?.trim()) {
        pieces.push(truncate(part.text.trim(), MESSAGE_CHAR_CAP))
      } else if (part.type === "tool" && part.tool) {
        const title = part.state?.title ? `: ${truncate(part.state.title, 120)}` : ""
        pieces.push(`[tool ${part.tool}${title}]`)
      }
    }
    out.push({ id, text: pieces.length > 0 ? `${role.toUpperCase()}:\n${pieces.join("\n")}` : null })
  }
  return out
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…(truncated)" : text
}
