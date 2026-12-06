# PLAN — opencode-memory v2: Wiki-Style Persistent Memory

Status: DESIGN APPROVED (pending 3 minor decisions below). No implementation started.

## Problem with v1 (current code in this repo)

v1 blew up context windows. Root causes, all verified in code:

1. `src/hooks/system.ts:24-35` — 60%/80% branches inject a save nag on EVERY chat
   request once threshold crossed (not gated on growth). Model obeys repeatedly.
2. Every `memory_save` costs a multi-hundred-word summary in tool args + result,
   accumulating in live context.
3. `src/tools/memory-seed.ts` returns ALL projects' trees/READMEs/manifests in ONE
   tool result (tens of thousands of tokens), then demands per-project saves.
4. `memory_recall` returns up to 20 full paragraph entries; session files append
   snapshots forever and grow unboundedly.
5. Write path is push-based (nag to save); read path is passive (nothing ever
   tells the model to recall). Backwards: expensive writes, no reads.

Also: v1 was silently disabled ~Mar-Jun 2026 — a config rewrite dropped it from
the `plugin` array in `~/.config/opencode/opencode.json` when opencode-claude-auth
was added. Nobody noticed because recall never happened anyway.

## v2 Design Principles

- Tiny always-loaded surface (TOC + matched project overview), everything else
  pulled on demand.
- All knowledge WRITING happens out-of-band (never spends live-session context).
- Machinery over rules: everything that must happen reliably is code, not prose.
  Exactly ONE behavioral rule remains (recall-before-claiming-ignorance).
- Wiki = plain markdown + YAML frontmatter. Obsidian-compatible by accident,
  not by dependency. Portable, human-readable, tool-agnostic.
- TOC is DERIVED from page frontmatter at read time. Never a maintained file.
- Pages are read-merge-rewritten, never appended. Size caps enforced by the
  write tool (reject + "distill harder"), not by convention.

## Storage Layout

```
~/wiki/                          # location configurable; plain dir, no deps
  projects/
    <name>/overview.md           # per-codebase context; frontmatter code_path
  topics/
    <slug>.md                    # cross-project knowledge (s3, cribl, sqs...)
  investigations/
    <YYYY-MM-DD>-<slug>.md       # raw janitor/bootstrap output; low quality bar
```

Flat `topics/` to start — per-platform subdirs only if volume demands (structure
is earned). Git optional: if the dir is a repo, tools commit after writes; if
not, they don't care. NOT a hard requirement.

### Frontmatter (OKF-compatible)

```yaml
---
type: Project | Topic | Investigation
title: "..."
description: "one line — THIS feeds the derived TOC"
tags: [lowercase]
timestamp: ISO-8601
code_path: /code/loltracker      # Project pages only; join key to cwd
---
```

## Components (all SDK capabilities verified against @opencode-ai/plugin 1.2.27)

| # | Component        | Mechanism                                    |
|---|------------------|----------------------------------------------|
| 1 | TOC injection    | experimental.chat.system.transform — scan wiki frontmatter (readdir + first lines), inject topic list. Budget ~600-800 tokens. Inject once per session where possible. |
| 2 | Project inject   | Same hook. Match PluginInput.directory against Project pages' code_path (prefix match). Inject that overview. Deterministic — no rule, no pointer files. |
| 3 | memory_recall    | tool() — load ONE page by slug/path. Also list investigations by keyword/date. |
| 4 | memory_write     | tool() — validates frontmatter (type, description non-empty), enforces size cap (~150 lines), read-merge-REWRITE semantics, optional git commit. Rejects non-conforming writes with actionable error. |
| 5 | Janitor          | event: session.idle (+ debounce) — reads transcript delta via client.session.messages using per-session cursor (own state file), distills via session.promptAsync with cheap model into investigation notes / topic updates. Zero live-context cost. |
| 6 | Bootstrap        | tool: memory_bootstrap — batch-mode janitor over ENTIRE session history (user decision: full depth, all sessions, token spend accepted). Orchestrates out-of-band: iterate sessions, distill per session/batch via promptAsync, write incrementally. Live session sees progress summaries only. Data source: SDK client preferred (session list + messages); raw sqlite (~/.local/share/opencode/opencode.db — session/message/part tables, verified schema) as fallback. Sets code_path on project pages from session.directory column. |
| 7 | /memorize        | command — "capture this now" precision save.  |
| 8 | Compaction hook  | KEPT but demoted: single injection asking for a save if compaction ever fires. Last-ditch only. |

### Deleted from v1 (the entire blowup surface)

- 10K/60%/80% token nag injections (system.ts)
- Snapshot-append session files (storage.ts)
- memory_seed single-output project dump
- Global MEMORY.md chronological index format

## Save-Trigger Strategy (the "compaction never fires" problem)

1. PRIMARY: janitor on session.idle — harvests weeks-long sessions at natural
   pauses, out-of-band, cheap model.
   - NOTE: session.idle firing semantics (per-turn vs per-quiet-period) NOT yet
     verified — confirm during implementation; debounce handles either case.
2. /memorize for deliberate capture.
3. Compaction hook as free last-ditch (rare).
4. NO in-session periodic saving. That model is dead.

### Quality ladder (from friend #2's design)

Janitor/bootstrap write Investigations (low bar, factual, date-prefixed).
Promotion to Topic/runbook-style pages is deliberate (human-triggered via
/memorize or asking the model). Raw capture cheap; promoted knowledge curated.

## The One Rule (global instructions)

"Before claiming you don't know how to access/debug/configure something, call
memory_recall with keywords from the task." Small, single-purpose. (Pending
user yes/no — see open decisions.)

## USER DECISIONS (locked)

- Bootstrap: FULL DEPTH — every session in history. Token spend accepted.
- Git: optional, not a hard requirement.
- v1 data (~/.config/opencode/memory/MEMORY.md + {project}/.opencode/memory/):
  PURGE before testing — user wants to test v2 alone. Purge requires explicit
  confirmation step at execution time (data-deletion protocol).
- Acceptance test: install on a SEPARATE box with its own session history,
  empty wiki, run bootstrap, evaluate what it builds. Plugin must be fully
  self-contained: no hand-seeded content, no machine-specific assumptions.
- Storage model: topics + projects (wiki-style). No chronological session log.
- Recall: derived-TOC injection + on-demand recall tools.
- No sharing/team features. Obsidian purely optional as a viewer.

## OPEN DECISIONS — RESOLVED

1. Janitor/bootstrap model: SAME AS SESSION MODEL. Cost not a concern.
   No separate model config needed.
2. Janitor debounce: APPROVED — >=30 min since last harvest AND >=5K new
   transcript tokens. Tunable constants.
3. Recall rule: YES — but NOT via AGENTS.md/instructions. Injected by the
   plugin itself in the same system.transform block as the TOC. Fully
   self-contained; travels with the plugin.

## Self-Containment (user requirement)

- Plugin code has full fs access in-process — NO permission config needed for
  ~/wiki (v1 precedent: wrote to ~/.config/opencode/memory with zero config).
- memory_write does all wiki writes; model never needs edit/write perms there.
- Wiki dir auto-created on first use.
- Recall rule injected via system hook — no AGENTS.md edits ever.
- Second-box setup = ONE config line (plugin array entry) + "run bootstrap".
- UNVERIFIED: whether plugins can register slash commands. Verify at build.
  Fallback: /memorize is optional sugar (a command .md file), since saying
  "memorize this" already triggers the memory_write tool.

## Build Order

1. Storage/format lib: frontmatter parse/write, TOC derivation, size-cap
   validation, read-merge-rewrite. (Pure functions, no SDK.)
2. TOC + project-overview injection hook (kills the biggest rule dependency).
3. memory_recall + memory_write tools.
4. Janitor (idle event, cursor state, promptAsync distillation).
5. Bootstrap (batch janitor over history; SDK first, sqlite fallback).
6. /memorize command + compaction hook rewrite.
7. Rip out v1: nag hooks, seed tool, old storage format.
8. Fresh-box acceptance test.

## Verification Checkpoints

- After (2): start sessions in/out of a known project dir; confirm TOC +
  correct overview injected; measure injected token count (<1K).
- After (4): long fake session -> idle -> investigation file appears; live
  session context unchanged.
- After (5): bootstrap on THIS box's 214 sessions; spot-check pages against
  known history (UniFi API paths, DOCKER_API_VERSION=1.43 gotchas should
  surface as topics/investigations).
- Final: fresh box end-to-end.

## Known Risks

- experimental.* hooks + undocumented sqlite schema may change between
  opencode versions. SDK client preferred over raw DB wherever possible.
- session.idle semantics unverified (see above).
- client.session.list existence assumed for bootstrap via SDK — verify at
  build time; sqlite fallback exists (schema verified on this box).
- Bootstrap distillation quality over old/noisy sessions unknown — acceptance
  test on fresh box is the judge.

## Box-2 Acceptance Test — Findings So Far (2026-07-31)

Verified working: install runbook, TOC/empty-wiki response, bootstrap batches,
resume after user abort (state-file cursors), mutex compiled in, no duplicate
processing (bootstrapDone 68/68 unique mid-run).

Learned about the host: OpenCode executes queued tool calls SEQUENTIALLY —
the bootstrap mutex never fires in practice; parallel-call "silence" is the
model pre-queuing calls in one turn (cosmetic, reports exist as tool results).
User messages queue behind long tool calls (session turn serialization).

Observed defect: duplicate Project pages for one codebase —
projects/jira-remindme/ AND projects/jira-remindme-overview/, same code_path,
different slugs. Parallel-race hypothesis weakened by 0 duplicate processing;
prime suspect is distiller slug drift across batches.

## TUNING PASS 1 — DONE (evidence: box-2 11-question diagnostic, 2026-08-01)

Diagnostic verdicts:
- jira-remindme dupe: created in batch 1, 36s apart, by two CONSECUTIVE
  sessions — distiller slug drift (likely derived "jira-remindme-overview"
  from the TOC path projects/jira-remindme/overview.md). NOT a race: state
  had 139/139 unique processed. → structural fix shipped.
- Topics: 75 pages, NO real near-duplicates (prefix families are namespacing).
  Slug-discipline fix dropped for lack of evidence.
- TOC budget bug found: 12,598 chars of descriptions vs 3,200 budget — the
  injected TOC silently hid ~75% of the wiki. Fixed.
- Zero FAILED, zero rejected writes; page quality good (8.7K-char max page,
  1.2K min; distiller judgment sane per box-2 agent review).

Shipped in this pass:
1. distill.ts resolveRelPath(): Project identity = code_path. Blocks matching
   an existing project page's code_path merge into it regardless of slug; new
   project slugs derive from basename(code_path). Fresh listPages() per block
   so same-run earlier writes are visible.
2. wiki.ts: TOC_CHAR_BUDGET 3,200 → 14,000 (~3.5K tokens); compact sectioned
   format (TOPICS/PROJECTS headers carry the path template, entries are bare
   slugs, sorted) — fits the 89-page corpus with headroom.
3. Detached bootstrap: lib/bootstrap-runner.ts singleton runner —
   action="start" returns immediately (fire-and-forget loop, per-session
   checkpoints), action="status" instant report (live counters + overall
   done/total), action="cancel" stops between sessions. Janitor pauses while
   a run is active (isBootstrapRunning guard) to avoid competing distillers.
4. NOT done in code: consolidation of the existing jira-remindme dupe on
   box 2 — one-time manual merge via prompt (see below), then the structural
   fix prevents recurrence.

Remaining known-good-enough: 5-min distill timeout unchanged (zero timeouts
observed across 139 sessions).

## TUNING PASS 2 — code review + research (RESEARCH-memory-systems.md)

Hard constraint from user: NO change may reduce capability. Token cost is
explicitly NOT a concern. No sharing/publishing tech for now.

Architecture validated by research: Letta ships no vector DB by default,
basic-memory ships semantic search off by default, Claude Code = MEMORY.md
index + on-demand topic files (same shape as our derived TOC). Cline's
read-all-memory-every-task is v1's blowup restated. => no vector DB, no
knowledge graph, no wikilinks. Lean design confirmed correct.

### Defect: investigations are a knowledge graveyard (user-identified)

An investigation (e.g. missing Slack logs) yields durable technique (event-time
vs wall-clock scoping, S3 query patterns) mixed into narrative. Today that
technique is (a) not in the TOC — investigations show only as a count, and
(b) never forced into a Topic page. Captured, then buried. Friend-2's
"promote investigation -> runbook" step was manual and never happens.

Fix (all additive):
1. Investigations listed in the TOC with descriptions (own section).
2. Distiller MUST dual-extract: investigation keeps the narrative AND the
   reusable technique goes to a Topic page, cross-linked.
3. memory_consolidate tool: retroactively sweep existing investigations,
   extract technique into Topics. Harvesting, NOT pruning — nothing deleted.

### Other changes

- Secret redaction at writePage (the single write choke point). NARROW by
  design: only AKIA keys, PRIVATE KEY blocks, bearer/authorization tokens,
  passwords in URLs, sk-style API keys. NEVER account IDs, ARNs, bucket
  names, hostnames, usernames — those are valuable content. Every redaction
  reported in the write result; nothing vanishes silently.
- memory_status tool: last harvests, page counts by type, sessions pending
  sweep, TOC size vs budget (answers "did anything get saved from my session").
- Distiller prompt: mem0 v3 anti-rot rules (existing page != everything
  captured; no detail contamination; no meta-extraction), candidate-page
  injection before generation, explicit no-credentials rule.
- listPages() caching with invalidate-on-write (resolveRelPath currently
  re-reads every page per distilled block). Zero behavior change.
- memory_recall filters: type/tag (optional args, default behavior unchanged).
- source_sessions frontmatter: provenance pointers, not retellings (Letta).
- TOC truncation must be visible (surface in memory_status).

REJECTED: NONE-verdict on merges (mem0) — risks a lazy skip of a real merge;
churn saved is not worth any capability risk. Vector DB, knowledge graph,
wikilinks, schema system, hard TTLs — see RESEARCH file for reasons.

### Follow-up: all long jobs must be detached

memory_consolidate initially shipped inline (5 LLM round-trips per call) —
same session-occupying flaw the detached bootstrap fixed. Generalized
bootstrap-runner into lib/job-runner.ts: a single background runner used by
both jobs, ONE job at a time process-wide (both drive distillation children
and write the same pages, so concurrent runs would race merges). Janitor
pauses on isJobRunning(). Both tools expose action=start|status|cancel.
RULE FOR FUTURE WORK: any tool doing more than one LLM round-trip must run
through job-runner, never inline.

---

## OPENCODE 2.x PORT (started 2026-12-06) — STATUS: PLAN, AWAITING APPROVAL

### Why
OpenCode 2.x (v2.4.5, 2026-12-04) rewrote the plugin API; 1.x plugins do not
load. Box 1 runs opencode 1.18.34. Goal: one package that loads on BOTH 1.x
(>=1.18.29) and 2.x, with zero capability loss, so other users are not forced
to upgrade in lockstep.

Sources: https://opencode.ai/docs/migrate-v1/ ,
https://opencode.ai/docs/build/plugins/migrate-v1 ,
https://opencode.ai/docs/build/plugins/server , types from
`@opencode/plugin@2.4.5` / `@opencode/client` (generated types.d.ts).

### V1 surface used today -> V2 equivalent
| V1 (today)                                   | V2                                                          |
|----------------------------------------------|-------------------------------------------------------------|
| `export const MemoryPlugin: Plugin` fn        | `Plugin.define({ id: "opencode-memory", setup(ctx) })`      |
| options 2nd arg (`wikiDir`)                  | `ctx.options.wikiDir`                                       |
| `directory`                                  | `ctx.location.directory`                                    |
| `tool: {...}` with zod `tool()`              | `ctx.tool.transform(e => e.add({ input: JSONSchema, ... }))`|
|   returns string                             |   returns `{ content: string }`; ctx has `sessionID`        |
| `event` hook, `session.idle`,                | `ctx.event.subscribe({ types: ["session.idle"] })`,         |
|   `properties.sessionID`                     |   `event.data.sessionID`; abort in setup cleanup            |
| `experimental.chat.system.transform`         | `ctx.session.hook("context")`, push `{type:"text",text}`    |
|   `input.model.limit.context`                |   only `event.model` ref -> look up limit via `ctx.model`   |
| `experimental.session.compacting` ctx push   | `ctx.session.hook("compaction")`, push to `event.system`    |
| `client.session.get` (`parentID`)            | `ctx.session.get({ sessionID })` (`parentID` still exists)  |
| `client.session.messages` (info+parts)       | `ctx.session.context({ sessionID })` — NEW message union    |
|                                              |   (User/Assistant/Shell/Compaction/...), not info+parts     |
| `client.config.providers()` context limit    | `ctx.model.list()` / model info `limit.context`             |
| `client.session.create({body:{parentID}})`   | `ctx.session.create({ parentID, title, model? })`           |
| `client.session.prompt({system, parts})`     | `ctx.session.prompt` has NO `system` field and returns the  |
|   returns reply parts                        |   inbox item, not the reply -> see Decision D2              |
| `client.session.abort`                       | `ctx.session.interrupt({ sessionID })`                      |
| bootstrap: bun:sqlite on opencode.db         | UNVERIFIED for 2.x — path/schema must be checked (step 5)   |

### Architecture: host adapter
Add `src/host/` with one interface the core depends on:
```
interface MemoryHost {
  directory: string
  getSession(id): Promise<{ parentID?: string } | null>
  getTranscriptMessages(id): Promise<TranscriptMessage[] | null>  // normalized
  getContextUsage(id): Promise<ContextInfo | null>
  contextLimitFor(model): Promise<number>
  runDistillSession(opts): Promise<DistillChannel | null> // create child,
      // prompt(system,text) -> reply text, follow-up prompt, abort
}
```
- `src/host/v1.ts` wraps the current client calls (behavior unchanged).
- `src/host/v2.ts` wraps `ctx`.
- `lib/*`, `hooks/*`, `tools/*` stop importing `@opencode-ai/plugin` types
  except at the edge. Tool definitions become a neutral spec table
  (name, description, JSON-schema args, execute) rendered to zod for V1 and to
  JSON Schema for V2, so descriptions/behavior cannot drift between hosts.
- `src/index.ts` default export = `{ ...Plugin.define({id, setup}), server }`
  (documented dual-export shape; V1 calls `server()`, V2 calls `setup()`).
  Supported on 1.18.29+ — box 1 is 1.18.34. Older 1.x: keep the named
  `MemoryPlugin` export so the function-style load still works (verify).

### Build order (one step at a time, each reviewed before the next)
1. Host adapter + V1 adapter only. Pure refactor, zero behavior change.
   Existing 96-assertion suite must pass unchanged (mockClient -> mock host).
2. Neutral tool spec table; V1 rendering. Suite + `opencode debug agent build
   | grep memory_` lists 7 tools on 1.18.34.
3. V2 adapter: tools, `context` hook injection (TOC + idempotence guard on
   `event.system`), compaction hook, `session.idle` subscription with cleanup.
4. V2 distillation channel (Decision D2) + transcript normalizer for the new
   message union (text, tool calls, shell, compaction summaries).
5. V2 bootstrap: verify where 2.x keeps session history (db path, tables);
   adapt `db.ts` or switch bootstrap to `ctx.session.list` + `context`.
6. Isolated V2 smoke test WITHOUT touching box 1's v1 install: v2 binary in a
   scratch dir, XDG_CONFIG/DATA/STATE/CACHE pointed at scratch, scratch wiki
   copy. Verify: tools listed, index injected, recall/write work, janitor
   harvests a session, bootstrap sees history.
7. Regression run on 1.18.34 again (dual export must not break V1).
8. Docs: README install for both (`plugin` vs `plugins` object form;
   V2 local paths must be DIRECTORIES -> `/code/opencode-memory/dist`? verify),
   AGENTS.md SDK section, README changelog entry.

### Decisions — APPROVED 2026-12-06: D1 dual (short term), D2 (a), D3 yes
Status: branch `v2-port` created.
- Step 1 DONE (2026-12-06, uncommitted): `src/host/types.ts` (MemoryHost),
  `src/host/v1.ts` (createV1Host + v1IdleEventHook). distill, janitor (now a
  neutral `(sessionID) => Promise<void>` handler), bootstrap/consolidate
  runners and tools take MemoryHost. Tests drive the core through the V1
  adapter with the mocked 1.x client; 96/96 green; sabotaging the adapter
  fails 3+ assertions; live on 1.18.34: 7 tools listed, context_usage works.
  Committed as e9ddabb.
- Step 2 DONE (2026-12-06): `src/tools/spec.ts` (ToolSpec,
  defineTool with inferred typed args, toJsonSchema). All 7 tools are specs;
  `toV1Tools` in host/v1.ts renders them via zod. Rendered 1.x definitions
  are byte-identical to before (zod JSON Schema snapshot diff). Suite 112/112;
  new section asserts 1.x zod schema == 2.x JSON Schema per tool (sabotage
  of enum rendering fails 4). Live on 1.18.34: 7 tools, memory_recall works.
- RISK for step 3: host/v1.ts imports `@opencode-ai/plugin/tool` at RUNTIME
  (value import of `tool`). Under 2.x that package may not resolve, which
  would fail the whole module load. Fix in step 3: load the V1 adapter with a
  dynamic import inside `server()`, keep the top-level module free of 1.x
  value imports, and verify by loading dist/index.js with no
  @opencode-ai/plugin installed.
  Committed as e947389.
- Steps 3+4 DONE (2026-12-06): default export `{ id, setup, server }`; each
  entry dynamically imports its adapter (host/v1-plugin.ts, host/v2-plugin.ts)
  so neither SDK is needed by the other generation — 1.18.34 loader verified
  in source (readV1Plugin: default object with id+server; file plugins MUST
  export id). Named `MemoryPlugin` export removed (older loaders would call
  it). inject.ts is now a neutral `createInjector`; compaction is a const.
  host/v2.ts: tools via ctx.tool.transform (codemode:false), `context` hook
  injection with model limit from ctx.model.list, `compaction` hook,
  ctx.event.subscribe(session.idle), distillation = session.create(parentID)
  + instructions.entry.put(system) + prompt + wait + context (last assistant
  after our prompt), interrupt on timeout. 2.x messages normalized to the
  transcript shape. Suite 150/150; 4 sabotages each caught.
  Committed as 86460c7.
- Steps 5+6 DONE (2026-12-06, 29ac234): isolated live test on 2.4.5 (binary
  + XDG dirs + copy of opencode.db + clone of the wiki under
  ~/.cache/oc2; auth via `opencode auth login anthropic --method
  claude-code` with opencode-claude-auth 3.0.1). Answers:
  (1) session.context is post-compaction only -> history read from
      session_v2/session_message/session_part (parts win over data.content).
  (2) YES, a parentID child posts <background-result> into the parent and
      starts a new turn there -> children have no parent, archived.
  (3) shapes match generated types; verbatim rows saved as
      test/fixtures/v2-session-rows.json.
  (4) NEW: 2.4.5 never emits session.idle -> session.execution.* events.
  (5) NEW, SERIOUS: a child on the build agent obeyed the transcript (37 tool
      calls in /code/opencode-memory incl. npm build + git commit as Leon;
      commit was soft-reset, nothing pushed). Fix: hidden agent
      opencode-memory-distiller (system = DISTILL_SYSTEM, deny *), context
      hook strips tools. Live: janitor harvest wrote + merged + redacted a
      page; bootstrap limit=2 distilled 2 sessions from v2 tables.
  (6) `opencode run` shuts the location down right after the turn, so a
      janitor started at its end is cancelled (1.x had the same tail loss).
- Step 7 DONE: 1.18.34 live — 7 tools, wikiDir option, injection 43,369
  chars; suite 165/165.
- Step 8 DONE: README (2.x `plugins` directory form, troubleshooting,
  changelog), AGENTS.md (dual host, verified 2.x facts).
- (a) DONE: 1.x distiller children run as the same tool-less agent (config
  hook). Live 1.18.34: agent shows every tool false; a planted "run a shell
  command" instruction produced a page and 0 tool calls. Suite 172/172.
- (b) merge v2-port -> main and push: approved. (c) scratch cleanup:
  approved. (d) actual upgrade of box 1: ON HOLD, to discuss.

### Not in scope
- opencode-graph (user is dropping it).
- Converting box 1's opencode.json to native V2 shape (do at actual upgrade).
