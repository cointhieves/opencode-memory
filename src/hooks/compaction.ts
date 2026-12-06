/**
 * Last-ditch capture before compaction wipes context. The janitor is the
 * primary capture path (out-of-band, on idle); this fires only in the rare
 * case compaction actually happens, and injects ONCE — no nagging.
 *
 * Host-neutral text; each host adapter adds it to its compaction request
 * (1.x: `experimental.session.compacting` context, 2.x: `compaction` hook).
 */
export const COMPACTION_NOTE =
  "MEMORY: This session is being compacted. If it produced durable, reusable " +
  "knowledge not yet in the wiki (root causes, access patterns, deployment " +
  "details, key decisions), call memory_write now — one Topic/Investigation/" +
  "Project page with distilled content. If nothing durable was learned, do nothing."
