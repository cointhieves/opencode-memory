import { existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import type { TranscriptMessage } from "./transcript.js"
import { normalizeV2Messages } from "./transcript-v2.js"

/**
 * Which OpenCode generation's tables to read. 1.x stores sessions in
 * session/message/part. 2.x migrates everything into session_v2 /
 * session_message / session_part on first start and writes only there, while
 * the 1.x tables stay behind frozen — so the choice follows the host that
 * loaded the plugin, never the mere presence of a table (a database that
 * has been opened by 2.x once still serves 1.x from the old tables).
 */
let historySchema: "v1" | "v2" = "v1"

/** Called once by each host entry point */
export function setHistorySchema(schema: "v1" | "v2"): void {
  historySchema = schema
}

export interface HistorySession {
  id: string
  directory: string
  title: string
  timeCreated: number
  messageCount: number
}

/**
 * Read-only access to OpenCode's own session store
 * (~/.local/share/opencode/opencode.db). Used by bootstrap to enumerate
 * historical sessions across all projects, and under 2.x also by the janitor:
 * the 2.x plugin API only exposes a session's post-compaction context, while
 * the database keeps the full history the janitor needs.
 *
 * bun:sqlite ships with the Bun runtime OpenCode plugins execute in — no
 * dependency added. The schema is internal to OpenCode, so every access is
 * wrapped and failure degrades to "bootstrap unavailable", never a crash.
 */
export function getDbPath(): string {
  const dataHome = process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share")
  return join(dataHome, "opencode", "opencode.db")
}

export async function openDb(): Promise<any | null> {
  try {
    const dbPath = getDbPath()
    if (!existsSync(dbPath)) return null
    const { Database } = await import("bun:sqlite")
    return new Database(dbPath, { readonly: true })
  } catch {
    return null
  }
}

/** All top-level sessions (no subagent children), oldest first so that
 * newer knowledge wins merge conflicts during bootstrap. */
export function listHistorySessions(db: any): HistorySession[] {
  if (historySchema === "v2") return listHistorySessionsV2(db)
  try {
    const rows = db
      .query(
        `SELECT s.id, s.directory, s.title, s.time_created,
                (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS message_count
         FROM session s
         WHERE s.parent_id IS NULL
         ORDER BY s.time_created ASC`
      )
      .all()
    return rows.map((r: any) => ({
      id: r.id,
      directory: r.directory ?? "",
      title: r.title ?? "",
      timeCreated: r.time_created ?? 0,
      messageCount: r.message_count ?? 0,
    }))
  } catch {
    return []
  }
}

/** Load a session's messages+parts from the DB in the SDK message shape */
export function getSessionMessages(db: any, sessionID: string): TranscriptMessage[] {
  if (historySchema === "v2") return normalizeV2Messages(getRawV2Messages(db, sessionID))
  try {
    const messageRows = db
      .query(`SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC`)
      .all(sessionID)
    const partRows = db
      .query(`SELECT message_id, data FROM part WHERE session_id = ? ORDER BY id ASC`)
      .all(sessionID)

    const partsByMessage = new Map<string, any[]>()
    for (const row of partRows) {
      try {
        const part = JSON.parse(row.data)
        const list = partsByMessage.get(row.message_id) ?? []
        list.push(part)
        partsByMessage.set(row.message_id, list)
      } catch {}
    }

    const messages: TranscriptMessage[] = []
    for (const row of messageRows) {
      try {
        const info = JSON.parse(row.data)
        if (!info.id) info.id = row.id
        messages.push({ info, parts: partsByMessage.get(row.id) ?? [] })
      } catch {}
    }
    return messages
  } catch {
    return []
  }
}

function listHistorySessionsV2(db: any): HistorySession[] {
  try {
    const rows = db
      .query(
        `SELECT s.id, s.directory, s.title, s.time_created,
                (SELECT COUNT(*) FROM session_message m
                  WHERE m.session_id = s.id AND m.type IN ('user', 'assistant')) AS message_count
         FROM session_v2 s
         WHERE s.parent_id IS NULL
         ORDER BY s.time_created ASC`
      )
      .all()
    return rows.map((r: any) => ({
      id: r.id,
      directory: r.directory ?? "",
      title: r.title ?? "",
      timeCreated: r.time_created ?? 0,
      messageCount: r.message_count ?? 0,
    }))
  } catch {
    return []
  }
}

/**
 * A 2.x session's full history in the API message shape ({ id, type, ... }).
 * Messages migrated from 1.x keep their assistant content inline in `data`;
 * messages written by 2.x keep it in session_part rows (ordered by ordinal),
 * so parts win when present.
 */
export function getRawV2Messages(db: any, sessionID: string): any[] {
  try {
    const messageRows = db
      .query(`SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq ASC`)
      .all(sessionID)
    const partRows = db
      .query(`SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal ASC`)
      .all(sessionID)

    const partsByMessage = new Map<string, any[]>()
    for (const row of partRows) {
      try {
        const list = partsByMessage.get(row.message_id) ?? []
        list.push(JSON.parse(row.data))
        partsByMessage.set(row.message_id, list)
      } catch {}
    }

    const messages: any[] = []
    for (const row of messageRows) {
      try {
        const data = JSON.parse(row.data) ?? {}
        const message = { ...data, id: row.id, type: row.type }
        const parts = partsByMessage.get(row.id)
        if (parts && parts.length > 0) message.content = parts
        messages.push(message)
      } catch {}
    }
    return messages
  } catch {
    return []
  }
}
