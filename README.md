# opencode-memory

Wiki-style persistent memory for [OpenCode](https://opencode.ai) — a plain-markdown
knowledge base that is built automatically from your sessions and injected back into
every future session as a tiny table of contents.

## How it works

The plugin maintains a wiki of markdown pages (default `~/wiki`):

```
~/wiki/
  projects/<name>/overview.md    # per-codebase context (frontmatter: code_path)
  topics/<slug>.md               # cross-project knowledge (s3, cribl, docker...)
  investigations/<date>-<slug>.md# one-off troubleshooting write-ups
```

Every page carries YAML frontmatter with a one-line `description`. From those
descriptions the plugin derives a table of contents and injects it into the system
prompt of every session (budgeted at 10% of the model's context window — see
*Index sizing* below) together with one rule:
*before claiming you lack knowledge or access, check the wiki via `memory_recall`.*
If the session's working directory matches a Project page's `code_path`, that
project's overview is injected too. Everything else is pulled on demand.

Knowledge capture never spends your session's context:

- **Janitor** — when a session goes idle (debounced: ≥30 min AND ≥5K new tokens),
  a child session distills the transcript delta into wiki pages, out-of-band.
- **Bootstrap** — `memory_bootstrap` seeds the wiki from this machine's *entire*
  OpenCode session history (read from OpenCode's local database). Runs detached
  in the background; the session stays free and progress is polled on demand.
- **memory_write** — say "memorize this" any time; existing pages are
  read-merge-rewritten, never appended.
- **Compaction hook** — if compaction ever fires, one save request is injected.
  No periodic save nagging, ever.

Pages are validated on write: frontmatter required, one-line description required,
body capped at 150 lines. Distill, don't narrate.

**Credentials never reach disk.** Every write passes through a redaction filter
(AWS keys, private key blocks, bearer tokens/JWTs, vendor API keys, passwords in
URLs or assignments). It is deliberately narrow — account IDs, ARNs, bucket names,
hostnames and env-var *names* are valuable content and are left untouched — and
every redaction is reported in the write result, never silent.

**Investigations feed topics.** An incident write-up usually contains technique
that outlives it (query scoping rules, tool flags, access patterns). The distiller
is required to emit both: the Investigation for the narrative *and* a Topic
carrying the reusable part, standalone. `memory_consolidate` does the same sweep
retroactively over investigations that predate this behaviour — it only ever adds
or merges topics, and never modifies or deletes an investigation.

## Installation

These steps are written so that an OpenCode agent can execute them directly
("clone https://github.com/cointhieves/opencode-memory and install it per its README").
The repository previously lived at `omegaleon/opencode-memory`; that URL
redirects here.

**Already running this plugin on OpenCode 1.x and moving to 2.x?** Follow
[UPGRADING-TO-OPENCODE-2.md](UPGRADING-TO-OPENCODE-2.md): backup, plugin
update, config changes, the one-time Claude sign-in import, checks and
rollback. **Staying on 1.x?** Pin `opencode-claude-auth@2.2.1`; the unpinned
name now resolves to 3.x, which only loads on 2.x.

### Step 1 — Clone and build

```bash
git clone https://github.com/cointhieves/opencode-memory ~/opencode-memory
cd ~/opencode-memory
npm install
npm run build
```

Verify the build produced the entry point:

```bash
ls ~/opencode-memory/dist/index.js
```

Any other clone location works — adjust the paths below to match.

### Step 2 — Register the plugin

The same build works on **OpenCode 2.x** and on **OpenCode 1.x from 1.18.29**
(the first 1.x release that loads the combined `setup()`/`server()` plugin
shape). Check with `opencode --version`. The registration differs:

**OpenCode 2.x** — add the plugin *directory* (not `dist/index.js`; 2.x skips
configured file paths and resolves the entry from `package.json`) to the
`plugins` array, using the object form for options:

```json
{
  "plugins": [
    "existing-plugin-keep-me",
    { "package": "/home/YOUR_USER/opencode-memory", "options": { "wikiDir": "/data/wiki" } }
  ]
}
```

Without options, the plain string `"/home/YOUR_USER/opencode-memory"` works.
Leave out `options` to keep the wiki at `~/wiki`.

**OpenCode 1.x** — edit `~/.config/opencode/opencode.json` and add the built
plugin to the `plugin` array. **APPEND to the array — do not replace it.** Removing existing entries
silently disables other plugins (this exact mistake once disabled a previous
version of this plugin for months).

The path must be absolute, with the `file://` prefix (no `~`):

```json
{
  "plugin": [
    "existing-plugin-keep-me",
    "file:///home/YOUR_USER/opencode-memory/dist/index.js"
  ]
}
```

If the file has no `plugin` key yet, create it:

```json
{
  "plugin": ["file:///home/YOUR_USER/opencode-memory/dist/index.js"]
}
```

No other configuration is required — the wiki directory, injected TOC, and
recall rule all ship with the plugin. No AGENTS.md edits, no permission rules,
no instruction files.

To keep the wiki somewhere other than `~/wiki`, use the tuple form with a
`wikiDir` option (requires an OpenCode version with plugin options; older
versions ignore it and use `~/wiki`):

```json
{
  "plugin": [
    ["file:///home/YOUR_USER/opencode-memory/dist/index.js", { "wikiDir": "/data/wiki" }]
  ]
}
```

**Containers:** the wiki is the plugin's only copy of its knowledge. If
OpenCode runs in a container, the plugin checkout and the wiki must both be on
persistent storage (a mounted volume), not in the container's home directory —
otherwise recreating the container silently deletes the whole wiki. Put the
clone on a mounted path, point the `file://` entry at it, and set `wikiDir` to
a mounted path as well. Recovery after a loss: re-run `memory_bootstrap`, which
rebuilds from OpenCode's session database (itself usually a mounted path).

### Step 3 — Verify the plugin is loaded

Restart OpenCode (the config is read at startup), then in a fresh session ask:

> call memory_recall with no arguments

Expected on a new machine: `The wiki is empty. Pages are created by the
background janitor, memory_write, or memory_bootstrap.` If the tool does not
exist, the plugin did not load — re-check the `file://` path and that
`dist/index.js` exists.

### Step 4 — Bootstrap from session history

In a session, say:

> run memory_bootstrap

It reads this machine's OpenCode session database (read-only) and starts a
**background run** — the tool returns immediately and the session stays free
while historical sessions are distilled into wiki pages one by one,
checkpointed as it goes. Then:

- *"how's the bootstrap going?"* → the model calls `action="status"` for an
  instant progress report (also visible in `{wiki}/.memory-state.json`)
- *"stop the bootstrap"* → `action="cancel"`, stops between sessions;
  starting again later resumes where it left off

It is resumable and idempotent — processed sessions are never redone, and a
crash or restart mid-run loses at most the one session being distilled. Skip
this step if the machine has no session history worth mining.

### Step 5 (optional) — Obsidian

Git needs no setup: the wiki is initialised as a git repo on its first write
and every write is committed (disable with `OPENCODE_WIKI_GIT=0`).

Open the wiki directory as an Obsidian vault to browse/search/graph the pages.
Optional; the plugin works identically without it.

### Troubleshooting

- **memory tools missing** — plugin not loaded: wrong `file://` path, missing
  build, or the config edit replaced instead of appended. OpenCode logs
  `loading plugin` even when the file does not exist and reports no error, so
  check that the path really exists (`ls` the `dist/index.js` it names).
- **Wiki suddenly empty** — check `memory_status` for the `Wiki:` path it is
  using; in a container, a wiki on non-persistent storage is lost when the
  container is recreated (see Step 2).
- **"Bootstrap unavailable"** — OpenCode's session DB was not found at
  `$XDG_DATA_HOME/opencode/opencode.db` (default
  `~/.local/share/opencode/opencode.db`), or the runtime lacks `bun:sqlite`.
  The rest of the plugin works fine without bootstrap.
- **Status shows FAILED sessions** — those distillations timed out or errored;
  they are not marked done and are retried automatically on the next
  `memory_bootstrap` run.
- **No `[MEMORY]` block in sessions** — the TOC is only injected once the wiki
  has at least one page.
- **1.x: "Path plugin ... must export id" or "Plugin export is not a
  function"** — the OpenCode 1.x release is older than 1.18.29 and cannot load
  the combined 1.x/2.x entry point. Upgrade OpenCode, or pin the plugin to
  commit `7e335f9` (the last 1.x-only build).
- **2.x: janitor never harvests after `opencode run`** — expected. A one-shot
  `opencode run` closes its location as soon as the turn ends, which stops the
  harvest it just started (1.x lost the tail of short-lived sessions the same
  way). Interactive sessions are harvested normally; anything missed is picked
  up by the next `memory_bootstrap`.
- **"memory: distillation" sessions** — the distiller's child sessions. On both
  versions they run as the hidden, tool-less `opencode-memory-distiller` agent
  (check with `opencode debug agent opencode-memory-distiller`: every tool is
  `false`). On 2.x they are archived so they stay out of the session list.

## Tools

- `memory_recall` — no args: list all pages. `query`: keyword search.
  `page`: load one page in full. `type` / `tag`: filters.
- `memory_write` — create or update a page (`Topic` / `Investigation` / `Project`).
  Updates replace the page; the tool rejects oversized or unstructured writes.
- `memory_bootstrap` — `action=start|status|cancel`; background distillation of
  historical sessions.
- `memory_consolidate` — `action=start|status|cancel`; background promotion of
  reusable technique out of investigations into topics (additive; nothing is
  deleted).
- `memory_status` — page counts, recent writes, whether this session has been
  harvested, sessions pending a bootstrap sweep, duplicate groups, index-budget
  health.
- `memory_prune` — report duplicate/overlapping pages; delete one after
  explicit user approval (dry run by default).
- `context_usage` — current token usage and context limit.

## Index sizing and growth

The injected index carries one line per page (`slug: description`), averaging
~160 chars / ~50 tokens. The budget is **10% of the model's context window**,
scaled per session — a page missing from the index is a page the model never
learns exists, so this is sized for discoverability rather than token thrift.

```
| Model context | Index budget    | ≈ tokens | ≈ pages |
|---------------|-----------------|----------|---------|
| 32K           | 10,400 chars    | 3,200    | 65      |
| 128K          | 41,600 chars    | 12,800   | 260     |
| 200K          | 65,000 chars    | 20,000   | 400     |
| 1M            | 325,000 chars   | 100,000  | 2,000   |
```

Budgets are tracked in characters (~3.25 chars/token for hyphenated technical
slugs, which tokenize denser than prose). When the model's context window is
unknown, a 60,000-char fallback applies.

Growth is bounded by **distinct subjects, not session count**:

- **Topics merge instead of multiplying.** Before writing, the distiller is
  shown the index plus the full content of the pages most likely to match, and
  is required to merge rather than create near-duplicates. Ten sessions about
  Cribl backpressure converge on one page.
- **Project pages are keyed on `code_path`**, so one repo can only ever have
  one overview no matter what slug a distiller invents.
- **Investigations leave the index once consolidated.** `memory_consolidate`
  promotes their reusable technique into topics; the incident file stays on
  disk and stays searchable, but stops occupying index space. This is what
  keeps per-session artifacts from accumulating in the always-loaded surface.
- **Duplicates are detected and prunable.** `memory_status` reports pages
  sharing a `code_path` or differing only by a generic slug affix;
  `memory_prune` removes the leftover after you approve a merge.

If the index ever exceeds budget, `memory_status` says so explicitly (pages are
never dropped silently) and reports usage in both chars and estimated tokens.
Raise `OPENCODE_WIKI_TOC_SHARE`, pin `OPENCODE_WIKI_TOC_BUDGET`, or consolidate
and prune to reclaim space.

## Configuration

- `OPENCODE_WIKI_DIR` — wiki location (default `~/wiki`). Takes precedence
  over the `wikiDir` plugin option.
- `wikiDir` plugin option — wiki location set in `opencode.json` (see Step 2).
  Used when `OPENCODE_WIKI_DIR` is unset; default `~/wiki`.
- `OPENCODE_WIKI_PROMPT_TIMEOUT_MS` — per-prompt timeout for distillation
  child sessions (default 300000 = 5 min). A timed-out child is aborted.
- `OPENCODE_WIKI_GIT` — set to `0` to disable automatic git init/commit of the wiki.
- `OPENCODE_WIKI_TOC_CEILING` — optional absolute cap (chars) on the injected index.
- `OPENCODE_WIKI_TOC_DESC_CHARS` — optional clip for descriptions on index lines only.
- `OPENCODE_WIKI_TOC_SHARE` — share of the model's context window the index may
  use (default `0.1` = 10%; max `0.5`).
- `OPENCODE_WIKI_TOC_BUDGET` — pin the index to a fixed char count, disabling
  context-based scaling. Only needed to override the default behaviour.
- **Git (automatic, recommended)** — the wiki is initialised as a git repo on
  first write and every write is committed. Page writes are LLM-generated
  merges into a source of truth, so history is the recovery path when one goes
  wrong. Disable with `OPENCODE_WIKI_GIT=0`. Nothing is ever pushed anywhere.
- **Obsidian (optional)** — open the wiki dir as a vault to browse/search/graph it.
  The plugin neither knows nor cares.

## Page format

```markdown
---
type: Topic
title: "s3-troubleshooting"
description: "S3 access debugging — try aws --profile default first; bucket policy vs IAM gotchas"
tags: [aws, s3]
timestamp: 2026-07-31T12:00:00Z
---

...body (max 150 lines)...
```

`description` is what appears in the injected TOC — it earns the page its
discoverability. Project pages additionally carry `code_path: /abs/path/to/repo`,
which is how sessions in that directory get the overview injected automatically.

## Development

```bash
npm run typecheck    # Type-check without emitting
npm run build        # Build to dist/
npm test             # Regression suite (requires a build first)
```

The suite in `test/run.mjs` is deliberately fixture-driven, and the fixtures
for reported defects are copied verbatim from the reports rather than
re-authored — the original bugs survived internal testing precisely because the
fixtures were written by the same mental model that wrote the code. Add a
fixture for every defect found in the wild.

## Changelog

Newest first, stamped in UTC. See `git log` for full detail.

### 2026-12-06T23:00Z — upgrade guide for OpenCode 2.x

Added [UPGRADING-TO-OPENCODE-2.md](UPGRADING-TO-OPENCODE-2.md): step-by-step
1.x → 2.4.x upgrade for local installs, with this plugin and
opencode-claude-auth, including verification and rollback.

### 2026-12-06T21:15Z — drop the @opencode/plugin dev dependency

It was only needed for TypeScript types, but installing it pulled in npm's
own tooling (tar, cross-spawn, glob, minimatch), which had 23 open security
advisories. The few 2.x types used are now declared in `src/host/v2-api.ts`.
`npm install` is about 150 MB lighter; nothing changes at runtime.

### 2026-12-06T21:00Z — fix: bootstrap found 0 sessions on OpenCode 1.18.x

OpenCode 1.18.x calls the 2.x `setup()` entry as well as `server()` (it bundles
a preview of the 2.x plugin runtime). `setup()` switched the shared history
reader to the 2.x tables before failing on the preview's partial context, so
`memory_status` and `memory_bootstrap` saw no sessions on a 1.x database.
`setup()` now does nothing unless it gets a full 2.x context. Nothing else was
affected: distillation, injection and tools all ran through the 1.x entry.

### 2026-12-06T19:30Z — OpenCode 2.x support (same build runs on 1.x)

One default export serves both generations: OpenCode 2.x calls `setup(ctx)`,
OpenCode 1.x (1.18.29+) calls `server()`. Each entry loads only its own
adapter, so neither SDK has to be installed for the other. Tools are declared
once and rendered per host; a test asserts the 1.x and 2.x schemas match.
1.x behaviour is unchanged (tool definitions are byte-identical to the
previous build).

Verified against a live, isolated OpenCode 2.4.5 with a copy of a real
session database. What 2.x needed beyond a straight port:

- **History comes from the database.** 2.x's `session.context` returns only
  the post-compaction context, which would have dropped everything between a
  harvest and a compaction. The janitor and bootstrap read `session_v2`,
  `session_message` and `session_part` instead (2.x migrates 1.x sessions into
  these on first start and keeps their IDs, so nothing is redistilled).
- **End-of-turn trigger.** 2.4.5 never emits `session.idle`; the janitor
  listens for `session.execution.succeeded/failed/interrupted`.
- **Distiller children are no longer sub-sessions.** A 2.x session with a
  parent is a subagent whose reply is posted into the parent, which started an
  extra turn in the user's session. Children have no parent and are archived.
- **Distiller children run as a hidden agent with no tools.** On the default
  `build` agent, a child treated the transcript as instructions: it answered
  the question quoted in it, and once made 37 tool calls in the repository,
  including a build and a git commit. `opencode-memory-distiller` replaces the
  system prompt with the distiller prompt and denies every tool. **This also
  applies on 1.x** (registered through the `config` hook), where children ran
  the default agent with all tools too. Verified on 1.18.34: a transcript that
  told the distiller to run a shell command produced a page and zero tool calls.

### 2026-09-23 — health review: silent-loss fixes, wikiDir option

From a full code review after a container rebuild wiped a live wiki (the
plugin checkout and `~/wiki` sat on the container's ephemeral layer; OpenCode
logged "loading plugin" for the missing file with no error). Every fix below
has a regression test that fails against the previous commit (23 failures).

- **A failed merge overwrote the existing page.** If the merge prompt timed
  out or came back unparseable, the distiller wrote only the new fragment over
  the whole page. The page is now left untouched and the failure is reported
  as `REJECTED` in job output. If nothing else from that transcript chunk was
  written, the chunk is retried; if other pages were written, only this page's
  new fragment is lost (never the existing page).
- **Long transcripts lost their oldest content.** Transcripts over 60K chars
  had their start dropped to fit one prompt, and the janitor cursor then moved
  past it for good. Measured on one machine: 13 of 127 sessions exceeded the
  cap; the largest lost ~95%. Transcripts are now split into chunks and each
  is distilled; the janitor cursor only advances over chunks that succeeded.
- **Janitor stalled after compaction.** Its token-growth debounce compared
  against the pre-compaction context size, which is larger than anything after
  compaction, so harvesting could stop for the rest of the session. A shrink
  now counts as a fresh start.
- **Timed-out prompts leaked.** The 5-minute timer was never cleared and the
  child session was never aborted, so it kept generating after being
  abandoned. Both fixed; the timeout is configurable
  (`OPENCODE_WIKI_PROMPT_TIMEOUT_MS`).
- **Hardening:** `memory_prune` deletes go through the same wiki-root
  traversal guard as reads/writes; a body-cap retry stays on the page's own
  path even if the model renames the slug; page titles are redacted like
  bodies and descriptions.
- **New `wikiDir` plugin option** so the wiki location can live in
  `opencode.json`. Default unchanged (`~/wiki`); `OPENCODE_WIKI_DIR` still
  takes precedence.
- Repository moved to `cointhieves/opencode-memory` (old URL redirects).

### 2026-08-06T14:38Z — injection cost instrumentation

Prompted by a report of ~25% context consumed early in a session. No sizing
defaults were changed — this adds the measurement needed to find out where the
tokens actually go, rather than tuning on a guess.

- **Idempotence guard on injection.** The system-prompt hook pushed its block
  unconditionally; if the host reuses the system array across turns, the index
  would be re-injected and compound every request. The block is now tagged and
  skipped if already present.
- **`memory_status` reports the plugin's real per-request cost** — index chars
  and tokens, project-overview chars and tokens, the total as a percentage of
  the model's context window, and the size actually injected on the last
  request (flagged if noticeably larger than expected, which would indicate
  host-side re-injection).
- Two knobs added but **disabled by default**, so behaviour is unchanged:
  `OPENCODE_WIKI_TOC_CEILING` (absolute cap on the index) and
  `OPENCODE_WIKI_TOC_DESC_CHARS` (clip descriptions on index lines only; the
  page keeps its full description).

Measured index cost at realistic description lengths, for reference when
reading `memory_status` output:

```
|  pages | index chars | ~tokens | % of a 1M window |
|--------|-------------|---------|------------------|
|    150 |      18,057 |   5,556 |             0.6% |
|    300 |      36,057 |  11,094 |             1.1% |
|    600 |      72,057 |  22,171 |             2.2% |
|  1,200 |     144,057 |  44,325 |             4.4% |
|  2,000 |     240,057 |  73,864 |             7.4% |
```

### 2026-08-03T21:46Z — silent data loss fixes + regression suite

From an external defect report (fresh install, 85 sessions bootstrapped, 21
documents / ~10,400 lines imported, 30 investigations consolidated, 304 pages).
Every defect below was **silent**: the tool reported success, `failed: 0`, and
content was simply gone. Measured page-loss rate before the fixes: 5 of the
first 13 sessions (38%) lost at least one page.

Reported defects, all fixed:

- **Over-long description discarded the whole page**, and the session was still
  marked done, so it was never retried. A 150-line body of real engineering
  knowledge was thrown away because its one-line summary ran 30 chars long.
  Descriptions are now truncated on a word boundary and the truncation is
  reported; only empty descriptions, missing `code_path`, and over-cap bodies
  still hard-reject.
- **Investigation date prefixes compounded** (`2026-08-03-2026-08-03-2026-05-04-…`)
  and investigations could never merge, because the computed path always used
  today's date and so never matched a page written earlier. Leading dates are
  now stripped (repeatedly), the incident's own date is preferred over the
  harvest date, and merges match on the date-stripped slug.
- **Body-cap rejections had no retry** and were misreported as "nothing
  durable". Most acute on merges, which routinely exceed the cap: 2 of 5
  chunks of one import wrote nothing while the run reported `0 failed`. The
  distiller is now re-prompted with the actual validation error and asked to
  split overflow onto follow-up pages rather than dropping content.
- **Redaction destroyed identifiers rather than secrets** — Secrets Manager
  ARNs (22 across 5 documents), code references naming where a credential
  lives (`password = var.db_password`, `api_key = os.environ[...]`), and
  `${VAR}` placeholders inside URLs. All three are now exempt: a keyword
  preceded by `:` or `/` belongs to a URI/ARN/path, code accessors are
  recognised, and the URL pattern honours the same placeholder exemption the
  assignment pattern already had.
- **Cross-cutting**: an item whose pages were all rejected is no longer marked
  done — it is reported as failed and retried. Rejections are surfaced as
  `REJECTED` in job output instead of being swallowed into a silent array.
  The janitor no longer advances its cursor when every page was rejected.

Additional hardening found while auditing for the same class of bug:

- **Path traversal**: `memory_recall(page: "../../../etc/passwd")` resolved
  outside the wiki. All page paths are now resolved against the wiki root and
  refused if they escape.
- **Unparseable frontmatter made pages vanish**: a newline or quote in a title
  or description produced a file that failed to parse, so the page silently
  disappeared from the index, search and dedup while looking fine on disk.
  Frontmatter scalars are now flattened, and every write is read back —
  a page that cannot be parsed fails loudly instead.
- **Non-atomic state writes**: a crash mid-write corrupted
  `.memory-state.json`, which resets progress and re-bootstraps everything.
  Writes now go through a temp file plus atomic rename, and merge against the
  on-disk copy so concurrent jobs cannot drop each other's records.
- **Concurrent writes could silently lose content**: the janitor can write a
  page between a model's recall and its write. `memory_recall` now returns a
  `revision`, and `memory_write` accepts `expect_revision` and rejects a
  merge built on a stale read.
- **Git is now initialised automatically** in the wiki dir (disable with
  `OPENCODE_WIKI_GIT=0`), and git errors are reported by `memory_status`
  instead of being swallowed. Given every page is an LLM write into a source
  of truth, history is the recovery path, not a nicety.
- **Body cap now bounds characters as well as lines** — 150 lines of pasted
  log could still be megabytes.
- **The injected index states when it is incomplete**, so the model cannot
  conclude knowledge is absent when it is merely unlisted.

- **Added `npm test`** — 65 assertions covering all of the above. Fixtures for
  the reported defects are taken verbatim from the report rather than
  re-authored, which is precisely why the originals were missed: internal
  fixtures were written by the same mental model that wrote the patterns. The
  suite fails 27 assertions against the previous commit.

### 2026-08-03T20:53Z — index budget scales with the model's context window

- The index budget is no longer a fixed character count. It is now **10% of
  the model's context window** (`OPENCODE_WIKI_TOC_SHARE`), computed per
  session from the model passed to the injection hook. A 1M-token model gets
  325,000 chars / ~100,000 tokens (~2,000 pages); a 200K model gets 65,000
  chars / ~20,000 tokens (~400 pages). Verified at exactly 10.0% across 32K,
  128K, 200K, 1M and 2M windows.
  - Reported by users hitting the old 60,000-char cap on large-context models,
    where a fixed budget wasted the majority of an affordable index.
  - Char↔token math uses 3.25 chars/token — deliberately conservative, since
    hyphenated technical slugs tokenize denser than prose, so real cost lands
    at or under the configured share.
  - 60,000-char fallback still applies when the context window is unknown;
    `OPENCODE_WIKI_TOC_BUDGET` pins a fixed size and disables scaling.
- `memory_status` now reports index usage in chars **and** estimated tokens,
  as a percentage of budget, and names the context window it scaled from.

### 2026-08-02T20:02Z — status/index consistency

- `memory_status` was computing index truncation over *all* pages while the
  injection hook excludes consolidated investigations, so it over-reported
  omissions. Status now mirrors exactly what gets injected and reports how
  many investigations were excluded.

### 2026-08-02T19:56Z — index sizing, duplicate detection, pruning

- **Fixed premature index truncation.** The per-section budget split the total
  evenly across page types, so a wiki with many topics and few projects
  truncated topics at ~1/3 of the budget while total usage still looked low
  (box 2 reported 11,963/14,000 chars *with 86 pages omitted*). Replaced with
  max-min fair allocation: sections needing less than an equal share take only
  what they need and hand the rest back. Measured after the fix: 174 pages →
  0 omitted; 454 pages → 100% budget utilization with every section present.
- **Index budget 14,000 → 60,000 chars** (~15K tokens, ~350 pages) and
  overridable with `OPENCODE_WIKI_TOC_BUDGET`. The old value was fitted to a
  one-time measurement of box 2's wiki rather than derived from anything.
- **Consolidated investigations drop out of the index.** Once an
  investigation's reusable technique has been promoted into topics, listing
  the incident too spends index space on a second copy. The file stays on
  disk and stays searchable via `memory_recall`. This is the main brake on
  index growth — bounded by *distinct topics*, not by session count.
- **`memory_status` reports duplicates**: project pages sharing a `code_path`,
  and same-type pages whose slugs differ only by a generic affix
  (`-overview`, `-notes`, `-guide`…).
- **New `memory_prune` tool** — the wiki had no delete path, so duplicates
  were unresolvable. Dry run by default: it returns the page's full content
  for review and refuses to delete without an explicit `confirm=true` after
  user approval.

### 2026-08-02T18:30Z

- **Background job runner** (`bcb42cb`) — `memory_consolidate` no longer runs
  inline. Both long-running jobs (bootstrap, consolidate) share one detached
  runner with `action=start|status|cancel`; a job returns control to the
  session immediately and checkpoints per item. One job at a time process-wide;
  the janitor pauses while any job runs.
- **Credential redaction, investigation promotion, status tool** (`dd1b836`)
  - Secrets are stripped at `writePage`, the single write choke point.
    Deliberately narrow: AWS keys, private-key blocks, JWT/bearer tokens,
    vendor API keys, URL and assigned passwords. Account IDs, ARNs, bucket
    names, hostnames and env-var *names* are never touched. Redactions are
    always reported, never silent.
  - Investigations are listed individually in the injected index (previously a
    bare count, which buried reusable technique), and the distiller must now
    dual-extract: the Investigation narrative **and** a standalone Topic
    carrying the technique.
  - New `memory_consolidate` mines pre-existing investigations for technique
    (purely additive — never modifies or deletes an investigation).
  - New `memory_status`: page counts, recent writes, whether this session has
    been harvested, sessions pending a sweep, index-budget health.
  - Distiller improvements: candidate pages injected in full before generation,
    anti-rot rules, no-credentials rule, contradiction/supersession handling.
  - `source_sessions` provenance frontmatter; `memory_recall` `type`/`tag`
    filters; `listPages()` cached with invalidate-on-write.

### 2026-08-01T22:00Z

- **Stronger recall rule** (`0acef33`) — the injected rule now fires on topic
  match, not only when the model is about to claim ignorance.
- **Tuning pass from the box-2 acceptance test** (`45ef661`)
  - Project page identity is `code_path`, not the model-chosen slug — fixes
    duplicate pages for one repo.
  - Index budget raised 3,200 → 14,000 chars with a compact sectioned format;
    the old budget silently hid ~75% of an 89-page wiki.
  - Bootstrap detached with `start|status|cancel`.

### 2026-07-31T21:30Z — v2 rewrite

- **Wiki-style memory** (`7390795`) — replaced v1 entirely. Derived TOC
  injection, `code_path`-matched project overviews, idle-triggered background
  janitor, full session-history bootstrap, validated `memory_write`
  (frontmatter + 150-line cap + replace-only semantics). Removed v1's
  10K/60%/80% save nagging, snapshot-append session files, and `memory_seed`.
- Install runbook in this README (`93c8a9b`); concurrency guard and progress
  relay for bootstrap (`b5d02c2`, `0ff49d3`).

### 2026-02-23T00:00Z — v1 (superseded)

Chronological session logs in `~/.config/opencode/memory/MEMORY.md` plus
per-project session files, with in-session save reminders at 10K-token and
60%/80% context thresholds. The reminders fired on every request past the
threshold and blew up context windows; the whole approach was removed in v2.

## Design sources

This plugin borrows deliberately. Credit where it is due:

- **The OKF / Obsidian vault pattern** — YAML frontmatter with
  `type`/`title`/`description`/`tags`/`timestamp`, plain markdown as the
  storage format, a vault browsable in Obsidian and versioned in git.
- **A colleague's personal engineering wiki** — the two-tier split between
  per-codebase project pages and cross-project platform knowledge, the
  `code_path` field mapping a wiki page to a repo, and the
  investigation → runbook promotion ladder. These are the best ideas in the
  design; this plugin's contribution is enforcing them in code rather than in
  prose instructions.
- **Researched systems** — mem0 (extraction pipeline, anti-rot prompt rules,
  candidate-context lookup), Letta/MemGPT (git-versioned markdown memory,
  store pointers not retellings), basic-memory (frontmatter as a filterable
  index), Anthropic's Claude Code memory (index file + on-demand topic files,
  and its explicit guidance that credential stripping is the implementer's
  job). Full comparison and the explicit reject list — vector DB, knowledge
  graph, wikilinks, hard TTLs — are in `RESEARCH-memory-systems.md`.

## License

MIT
