/**
 * Regression suite for opencode-memory.
 *
 * Run:  npm test
 *
 * Every case here exists because something broke or could break silently.
 * Fixtures marked [DR] come verbatim from the 2026-08-03 external defect
 * report — they are deliberately NOT authored by whoever wrote the code they
 * test, which is exactly why they caught what internal fixtures missed.
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"

const wikiDir = mkdtempSync(join(tmpdir(), "memtest-"))
process.env["OPENCODE_WIKI_DIR"] = wikiDir
delete process.env["OPENCODE_WIKI_TOC_BUDGET"]
process.env["OPENCODE_WIKI_GIT"] = "0"
// Short prompt timeout so the timeout path is testable without a 5-minute wait
process.env["OPENCODE_WIKI_PROMPT_TIMEOUT_MS"] = "200"

const dist = new URL("../dist/", import.meta.url).href
const { redactSecrets } = await import(dist + "lib/redact.js")
const wiki = await import(dist + "lib/wiki.js")

let pass = 0
let fail = 0
const failures = []

function check(name, condition, detail = "") {
  if (condition) {
    pass++
  } else {
    fail++
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`)
  }
}

function section(title) {
  console.log(`\n── ${title}`)
}

/** Run a block; a throw is a test failure, never a crashed suite. */
function guard(name, fn) {
  try {
    return fn()
  } catch (err) {
    fail++
    failures.push(`${name} — threw: ${err instanceof Error ? err.message : err}`)
    return undefined
  }
}

// ───────────────────────────── redaction ─────────────────────────────
section("redaction: must PRESERVE identifiers (defect 4)")

const preserve = [
  ["[DR] secretsmanager ARN", "arn:aws:secretsmanager:us-east-1:123456789012:secret:dev/app/db-AbCdEf"],
  ["[DR] terraform var ref", "password = var.gitlabci_job_token"],
  ["[DR] terraform local ref", "password = local.db_password"],
  ["[DR] python os.environ", 'api_key = os.environ["SERVICE_API_KEY"]'],
  ["[DR] node process.env", "client_secret = process.env.CLIENT_SECRET"],
  ["[DR] CI token placeholder", "git clone https://gitlab-ci-token:${CI_JOB_TOKEN}@gitlab.example.com/x/y.git"],
  ["iam ARN", "arn:aws:iam::123456789012:role/CriblRole"],
  ["ssm path", "/prod/app/db/password"],
  ["account id", "AWS account 123456789012 in us-east-1"],
  ["bucket", "s3://indeed-detection-logs/cloudtrail/2026/08/"],
  ["env var name", "token is stored in $SLACK_BOT_TOKEN"],
  ["angle placeholder", "password: <your-password-here>"],
  ["shell placeholder", "api_key: ${API_KEY}"],
  ["version pin", "Set DOCKER_API_VERSION=1.43 or every docker command fails"],
  ["uuid", "Site UUID is 88f7af54-98f8-306a-a1c7-c9349722b1f6"],
  ["mac", "MAC 66:5f:b6:c9:09:a5 must be in the override rule"],
  ["vault ref", "password = vault.read('secret/data/db')"],
]
for (const [name, input] of preserve) {
  const r = redactSecrets(input)
  check(`preserve: ${name}`, r.text === input, `got: ${r.text}`)
}

section("redaction: must REDACT real credentials")

const redact = [
  ["[DR] literal password", "password = hunter2supersecret", "hunter2supersecret"],
  ["[DR] literal api key", 'api_key = "a1b2c3d4e5f6g7h8i9j0"', "a1b2c3d4e5f6g7h8i9j0"],
  ["[DR] url real password", "https://user:hunter2realpass@example.com/repo.git", "hunter2realpass"],
  ["[DR] aws access key", "AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
  ["aws secret key", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
  ["github token", "token: ghp_16C7e42F292c6912E7710c838347Ae178B4a", "ghp_16C7e42F292c6912E7710c838347Ae178B4a"],
  ["slack token", "bot: xoxb-2334-4442-abcdefghijklm", "xoxb-2334-4442"],
  ["openai key", "OPENAI_API_KEY=sk-proj-abc123def456ghi789jkl012mno345", "sk-proj-abc123"],
  ["jwt", "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl", "eyJzdWIiOiIxMjM0NTY3ODkw"],
  ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA"],
]
for (const [name, input, secret] of redact) {
  const r = redactSecrets(input)
  check(`redact: ${name}`, r.found.length > 0 && !r.text.includes(secret), `got: ${r.text}`)
}

section("redaction: no mangled output (defect 4b)")
const mangle = redactSecrets('api_key = os.environ["SERVICE_API_KEY"]')
check("no corrupted trailing fragment", !mangle.text.includes('[REDACTED:api_key]SERVICE_API_KEY"]'), mangle.text)

// ────────────────────── description handling (defect 1) ──────────────────────
section("description: over-long is truncated, page survives (defect 1)")

const longDesc = "A ".repeat(200)
const redacted =
  guard("long description must not throw", () =>
    wiki.writePage({
      relPath: "topics/long-desc.md",
      type: "Topic",
      title: "Long",
      description: longDesc,
      tags: [],
      timestamp: "",
      body: "important body content that must survive",
    })
  ) ?? []
const longPage = wiki.readPage("topics/long-desc.md")
check("page written despite long description", longPage != null)
check("body preserved", longPage?.body.includes("important body content"))
check("description clipped to cap", (longPage?.description.length ?? 999) <= wiki.MAX_DESCRIPTION_CHARS)
check("truncation reported", redacted.includes("description-truncated"), JSON.stringify(redacted))

section("validation: hard rejects still reject")
for (const [name, page] of [
  ["empty description", { relPath: "topics/x.md", type: "Topic", title: "t", description: "", tags: [], timestamp: "", body: "b" }],
  ["missing code_path", { relPath: "projects/x/overview.md", type: "Project", title: "t", description: "d", tags: [], timestamp: "", body: "b" }],
  ["over-long body", { relPath: "topics/y.md", type: "Topic", title: "t", description: "d", tags: [], timestamp: "", body: Array(200).fill("l").join("\n") }],
]) {
  let threw = false
  try {
    wiki.writePage(page)
  } catch {
    threw = true
  }
  check(`reject: ${name}`, threw)
}

// ────────────────────── investigation dates (defect 2) ──────────────────────
section("investigation slugs: dates do not compound (defect 2)")

check("plain slug gets a date", /^investigations\/\d{4}-\d{2}-\d{2}-foo\.md$/.test(wiki.pathFor("Investigation", "foo")))
check(
  "dated slug keeps its own date, not today",
  wiki.pathFor("Investigation", "2026-05-04-foo") === join("investigations", "2026-05-04-foo.md"),
  wiki.pathFor("Investigation", "2026-05-04-foo")
)
check(
  "[DR] compounded slug collapses",
  wiki.pathFor("Investigation", "2026-08-03-2026-08-03-2026-05-04-ms-minutes") ===
    join("investigations", "2026-08-03-ms-minutes.md"),
  wiki.pathFor("Investigation", "2026-08-03-2026-08-03-2026-05-04-ms-minutes")
)
check("splitLeadingDate strips all prefixes", guard("splitLeadingDate", () => wiki.splitLeadingDate?.("2026-08-03-2026-05-04-foo").slug) === "foo")
check("date-only slug is not destroyed", guard("splitLeadingDate date-only", () => wiki.splitLeadingDate?.("2026-08-03").slug) === "2026-08-03")

section("investigation merge: matches across days (defect 2b)")
guard("write dated investigation", () =>
  wiki.writePage({
    relPath: "investigations/2026-05-04-sqs-drops.md",
    type: "Investigation",
    title: "SQS drops",
    description: "d",
    tags: [],
    timestamp: "",
    body: "original",
  })
)
const found = guard("findInvestigationBySlug exists", () => wiki.findInvestigationBySlug?.("2026-08-03-sqs-drops"))
check("finds earlier investigation by bare slug", found?.relPath === "investigations/2026-05-04-sqs-drops.md", String(found?.relPath))
check("idempotent: same slug twice resolves to one path", guard("bare slug lookup", () => wiki.findInvestigationBySlug?.("sqs-drops")) != null)

// ───────────────────────── frontmatter safety ─────────────────────────
section("frontmatter: hostile values stay parseable (unknown-unknown)")

for (const [name, title, description] of [
  ["newline in description", "T", "line one\nline two"],
  ["quotes", 'He said "hi"', 'desc with "quotes"'],
  ["colons", "a: b: c", "key: value: another"],
  ["brackets in tags", "T", "d"],
  ["tabs", "T\there", "d\tthere"],
]) {
  const rel = `topics/hostile-${name.replace(/\W+/g, "-")}.md`
  let ok = true
  try {
    wiki.writePage({ relPath: rel, type: "Topic", title, description, tags: ["a,b", "c]d"], timestamp: "", body: "body" })
  } catch {
    ok = false
  }
  check(`parses back: ${name}`, ok && wiki.readPage(rel) != null)
}

// ───────────────────────── path traversal ─────────────────────────
section("path traversal is refused (unknown-unknown)")

check("readPage refuses ../", guard("readPage traversal", () => wiki.readPage("../../../etc/passwd")) == null)
check("resolveWikiPath refuses escape", guard("resolveWikiPath escape", () => wiki.resolveWikiPath?.("../../evil.md")) == null)
check("resolveWikiPath allows normal", guard("resolveWikiPath normal", () => wiki.resolveWikiPath?.("topics/ok.md")) != null)
let traversalThrew = false
try {
  wiki.writePage({ relPath: "../../evil.md", type: "Topic", title: "t", description: "d", tags: [], timestamp: "", body: "b" })
} catch {
  traversalThrew = true
}
check("writePage refuses escape", traversalThrew)

// ───────────────────────── revision / CAS ─────────────────────────
section("page revision changes on write (concurrency guard)")

guard("write rev v1", () => wiki.writePage({ relPath: "topics/rev.md", type: "Topic", title: "R", description: "d", tags: [], timestamp: "", body: "v1" }))
const rev1 = guard("revision v1", () => wiki.pageRevision?.("topics/rev.md"))
guard("write rev v2", () => wiki.writePage({ relPath: "topics/rev.md", type: "Topic", title: "R", description: "d", tags: [], timestamp: "", body: "v2" }))
const rev2 = guard("revision v2", () => wiki.pageRevision?.("topics/rev.md"))
check("revision differs after edit", rev1 != null && rev2 != null && rev1 !== rev2, `${rev1} vs ${rev2}`)
check("missing page has sentinel revision", guard("revision missing", () => wiki.pageRevision?.("topics/nope.md")) === "none")

// ───────────────────────── TOC behaviour ─────────────────────────
section("TOC: budget, fairness, truncation reporting")

check("1M context ≈ 325k chars", guard("budget 1M", () => wiki.tocBudgetFor?.(1_000_000)) === 325_000)
check("200K context ≈ 65k chars", guard("budget 200K", () => wiki.tocBudgetFor?.(200_000)) === 65_000)
check("unknown context falls back", guard("budget 0", () => wiki.tocBudgetFor?.(0)) === wiki.TOC_CHAR_BUDGET)
check("tiny context respects floor", (guard("budget tiny", () => wiki.tocBudgetFor?.(100)) ?? 0) >= 8_000)

for (let i = 0; i < 300; i++) {
  guard("bulk write", () =>
    wiki.writePage({ relPath: `topics/bulk-${String(i).padStart(3, "0")}.md`, type: "Topic", title: "t", description: "y".repeat(150), tags: [], timestamp: "", body: "b" })
  )
}
guard("solo project write", () =>
  wiki.writePage({ relPath: "projects/solo/overview.md", type: "Project", title: "p", description: "d", tags: [], timestamp: "", codePath: "/code/solo", body: "b" })
)
const small = wiki.deriveTOC(undefined, 12_000)
check("unbalanced sections: small section still present", /^PROJECTS/m.test(small))
check("truncation is announced", small.includes("omitted"), small.slice(-120))
const big = wiki.deriveTOC(undefined, 325_000)
check("large budget omits nothing", wiki.tocTruncationCount(undefined, 325_000) === 0)
check("large budget lists more than small", big.length > small.length)

section("body caps: lines AND chars")
let charCapThrew = false
try {
  wiki.writePage({
    relPath: "topics/huge.md",
    type: "Topic",
    title: "t",
    description: "d",
    tags: [],
    timestamp: "",
    body: Array(10).fill("x".repeat(5_000)).join("\n"), // 10 lines, 50k chars
  })
} catch {
  charCapThrew = true
}
check("rejects huge body even within the line cap", charCapThrew)

// ───────────────────────── duplicate detection ─────────────────────────
section("duplicate detection")

wiki.writePage({ relPath: "projects/dupe-a/overview.md", type: "Project", title: "A", description: "d", tags: [], timestamp: "", codePath: "/code/same", body: "b" })
wiki.writePage({ relPath: "projects/dupe-b/overview.md", type: "Project", title: "B", description: "d", tags: [], timestamp: "", codePath: "/code/same/", body: "b" })
const dupes = wiki.findDuplicates()
check("detects shared code_path (trailing slash tolerant)", dupes.some((g) => g.reason.includes("code_path")))
check("deletePage removes a page", wiki.deletePage("projects/dupe-b/overview.md") === true)
check("no code_path dupes remain", !wiki.findDuplicates().some((g) => g.reason.includes("code_path")))

// ───────────────────────── distillation merges ─────────────────────────
section("distill: failed merge never overwrites an existing page (2026-09-23 review)")

const { distillTranscript: distillWithHost } = await import(dist + "lib/distill.js")
const { createV1Host, v1IdleEventHook } = await import(dist + "host/v1.js")
// The core takes a host-neutral MemoryHost; these tests drive it through the
// OpenCode 1.x adapter with a mocked 1.x client, exactly as the plugin does.
const distillTranscript = (client, opts) => distillWithHost(createV1Host(client), opts)

/**
 * Minimal stand-in for the SDK client: session.create returns a child ID,
 * session.prompt replays scripted replies in order. `null` simulates a
 * timed-out / empty reply without waiting on the real 5-minute timeout.
 */
function mockClient(replies) {
  const queue = [...replies]
  const calls = { prompts: 0, aborts: 0 }
  return {
    calls,
    session: {
      create: async () => ({ data: { id: "child-session" } }),
      prompt: async () => {
        calls.prompts++
        const next = queue.shift()
        return next == null ? { data: { parts: [] } } : { data: { parts: [{ type: "text", text: next }] } }
      },
      abort: async () => {
        calls.aborts++
        return { data: true }
      },
    },
  }
}

const victimBody = "EXISTING KNOWLEDGE: prod endpoint is https://api.internal:8443, requires mTLS"
guard("write merge victim", () =>
  wiki.writePage({ relPath: "topics/merge-victim.md", type: "Topic", title: "Victim", description: "d", tags: [], timestamp: "", body: victimBody })
)
const fragment =
  "## PAGE: Topic\nslug: merge-victim\ntitle: Victim\ndescription: d\ntags: []\nnew fragment only\n## END"

for (const [name, mergeReply] of [
  ["merge reply empty (timeout)", null],
  ["merge reply unparseable", "Sure! Here is the merged page, I combined everything."],
]) {
  const report = await distillTranscript(mockClient([fragment, mergeReply]), {
    transcript: "x".repeat(600),
    directory: "/tmp",
  })
  const after = wiki.readPage("topics/merge-victim.md")
  check(`${name}: existing body survives`, after?.body.includes("EXISTING KNOWLEDGE"), after?.body)
  check(`${name}: reported as skipped, not written`, report?.written.length === 0 && report?.skipped.length === 1, JSON.stringify(report))
}

const okMerge = await distillTranscript(
  mockClient([
    fragment,
    "## PAGE: Topic\nslug: merge-victim\ntitle: Victim\ndescription: d\ntags: []\n" + victimBody + "\nnew fragment only\n## END",
  ]),
  { transcript: "x".repeat(600), directory: "/tmp" }
)
const merged = wiki.readPage("topics/merge-victim.md")
check("successful merge is written", okMerge?.written.includes("topics/merge-victim.md"), JSON.stringify(okMerge))
check("successful merge keeps old + new", merged?.body.includes("EXISTING KNOWLEDGE") && merged?.body.includes("new fragment only"))

section("distill: a timed-out prompt is aborted and its timer released")
const hanging = mockClient([])
hanging.session.prompt = () => new Promise(() => {}) // never answers
const hungReport = await distillTranscript(hanging, { transcript: "x".repeat(600), directory: "/tmp" })
check("timed-out distillation returns null (retried later)", hungReport === null)
check("timed-out child session is aborted", hanging.calls.aborts === 1, `aborts=${hanging.calls.aborts}`)

// ───────────────────────── long transcripts ─────────────────────────
section("transcripts: long sessions are chunked, never truncated (2026-09-23 review)")

const { buildTranscriptChunks } = await import(dist + "lib/transcript.js")

/** 120 alternating messages of ~1,500 chars each ≈ 185K chars rendered */
const longSession = Array.from({ length: 120 }, (_, i) => ({
  info: {
    id: `msg_${String(i).padStart(3, "0")}`,
    role: i % 2 === 0 ? "user" : "assistant",
    ...(i % 2 === 1 ? { tokens: { input: 50_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } } : {}),
  },
  parts: [{ type: "text", text: `MARKER-${i} ` + "detail ".repeat(210) }],
}))

const chunks = guard("buildTranscriptChunks", () => buildTranscriptChunks(longSession)) ?? []
const joined = chunks.map((c) => c.text).join("\n")
check("long session splits into several chunks", chunks.length >= 3, `chunks=${chunks.length}`)
check("earliest content is kept", joined.includes("MARKER-0 "))
check("every message is present exactly once", longSession.every((_, i) => joined.split(`MARKER-${i} `).length === 2))
check("chunks stay near the cap", chunks.every((c) => c.text.length <= 60_200), chunks.map((c) => c.text.length).join(","))
check("last chunk's cursor is the last message", chunks.at(-1)?.lastMessageID === "msg_119", chunks.at(-1)?.lastMessageID)
check("chunk cursors increase", chunks.every((c, i) => i === 0 || c.lastMessageID > chunks[i - 1].lastMessageID))
const sinceChunks = guard("chunks since cursor", () => buildTranscriptChunks(longSession, "msg_100")) ?? []
check("cursor: only messages after it", sinceChunks.length === 1 && !sinceChunks[0].text.includes("MARKER-100 ") && sinceChunks[0].text.includes("MARKER-101 "))
check("short session is one chunk without a part header", (guard("short", () => buildTranscriptChunks(longSession.slice(0, 4))) ?? [])[0]?.text.startsWith("USER:"))

section("janitor: partial harvest advances the cursor only over what was captured")

const { createJanitorHook: createNeutralJanitor, tokenGrowth } = await import(dist + "hooks/janitor.js")
const createJanitorHook = (client, dir) => v1IdleEventHook(createNeutralJanitor(createV1Host(client), dir))
const state = await import(dist + "lib/state.js")

function janitorClient(replies) {
  const base = mockClient(replies)
  base.session.get = async () => ({ data: { id: "ses_long" } })
  base.session.messages = async () => ({ data: longSession })
  base.config = { providers: async () => ({ data: { providers: [] } }) }
  return base
}
const pageBlock = (slug) => `## PAGE: Topic\nslug: ${slug}\ntitle: ${slug}\ndescription: d\ntags: []\nbody for ${slug}\n## END`
const idle = { event: { type: "session.idle", properties: { sessionID: "ses_long" } } }

// Run 1: chunk 1 distils, chunk 2's prompt fails
await createJanitorHook(janitorClient([pageBlock("janitor-a"), null]), "/tmp")(idle)
const c1 = state.readState().cursors["ses_long"]
check("cursor stops at the end of the last captured chunk", c1?.lastMessageID === chunks[0]?.lastMessageID, `${c1?.lastMessageID} vs ${chunks[0]?.lastMessageID}`)
check("partial harvest leaves the debounce open for a retry", c1?.lastHarvest === 0, String(c1?.lastHarvest))

// Run 2: the remaining chunks all distil
await createJanitorHook(janitorClient([pageBlock("janitor-b"), pageBlock("janitor-c"), pageBlock("janitor-d")]), "/tmp")(idle)
const c2 = state.readState().cursors["ses_long"]
check("complete harvest moves the cursor to the last message", c2?.lastMessageID === "msg_119", c2?.lastMessageID)
check("complete harvest closes the debounce", (c2?.lastHarvest ?? 0) > 0)

section("janitor: token growth survives compaction (2026-09-23 review)")
check("normal growth is the difference", tokenGrowth?.(160_000, 150_000) === 10_000)
check("post-compaction shrink counts as fresh growth", tokenGrowth?.(20_000, 150_000) === 20_000)

section("hardening (2026-09-23 review)")

// deletePage must refuse to leave the wiki, like readPage/writePage do
const outside = join(wikiDir, "..", `outside-${process.pid}.md`)
writeFileSync(outside, "must survive")
check("deletePage refuses ../ traversal", wiki.deletePage(`../outside-${process.pid}.md`) === false)
check("file outside the wiki still exists", guard("outside exists", () => readFileSync(outside, "utf-8")) === "must survive")
rmSync(outside, { force: true })

// A secret in a title is redacted like one in the body
guard("write secret title", () =>
  wiki.writePage({ relPath: "topics/title-secret.md", type: "Topic", title: "rotate AKIAIOSFODNN7EXAMPLE", description: "d", tags: [], timestamp: "", body: "b" })
)
check("title secret redacted", !wiki.readPage("topics/title-secret.md")?.title.includes("AKIAIOSFODNN7EXAMPLE"))

// A body-cap retry that comes back under a different slug stays on the same page
const overLong = Array(200).fill("line").join("\n")
const retryReport = await distillTranscript(
  mockClient([
    `## PAGE: Topic\nslug: retry-target\ntitle: Retry\ndescription: d\ntags: []\n${overLong}\n## END`,
    "## PAGE: Topic\nslug: retry-target-renamed\ntitle: Retry\ndescription: d\ntags: []\nshort enough now\n## END",
  ]),
  { transcript: "x".repeat(600), directory: "/tmp" }
)
check("retry is written to the original slug", retryReport?.written.includes("topics/retry-target.md"), JSON.stringify(retryReport))
check("retry does not create a renamed page", wiki.readPage("topics/retry-target-renamed.md") == null)

section("wiki location: plugin option, env precedence")
{
  const envDir = process.env["OPENCODE_WIKI_DIR"]
  guard("setWikiDirOption", () => wiki.setWikiDirOption("/persistent/wiki"))
  check("env var still wins over the option", wiki.getWikiDir() === envDir, wiki.getWikiDir())
  delete process.env["OPENCODE_WIKI_DIR"]
  check("option applies without the env var", wiki.getWikiDir() === "/persistent/wiki", wiki.getWikiDir())
  guard("setWikiDirOption ~", () => wiki.setWikiDirOption("~/notes"))
  check("~/ is expanded", wiki.getWikiDir() === join(homedir(), "notes"), wiki.getWikiDir())
  guard("setWikiDirOption unset", () => wiki.setWikiDirOption(undefined))
  check("no option falls back to ~/wiki", wiki.getWikiDir() === join(homedir(), "wiki"), wiki.getWikiDir())
  process.env["OPENCODE_WIKI_DIR"] = envDir
}

section("tool specs: 1.x and 2.x hosts see the same tools (2026-12-06 port)")
{
  // Both hosts render one ToolSpec list: 1.x as zod via tool(), 2.x as JSON
  // Schema via toJsonSchema(). Any drift between the two renderings means a
  // tool behaves differently depending on the OpenCode version.
  const { z } = await import("zod")
  const { toJsonSchema } = await import(dist + "tools/spec.js")
  const { toV1Tools } = await import(dist + "host/v1.js")
  const factories = {
    context_usage: (await import(dist + "tools/context-usage.js")).createContextUsageTool,
    memory_recall: (await import(dist + "tools/memory-recall.js")).createMemoryRecallTool,
    memory_write: (await import(dist + "tools/memory-write.js")).createMemoryWriteTool,
    memory_bootstrap: (await import(dist + "tools/memory-bootstrap.js")).createMemoryBootstrapTool,
    memory_consolidate: (await import(dist + "tools/memory-consolidate.js")).createMemoryConsolidateTool,
    memory_status: (await import(dist + "tools/memory-status.js")).createMemoryStatusTool,
    memory_prune: (await import(dist + "tools/memory-prune.js")).createMemoryPruneTool,
  }
  const specs = Object.values(factories).map((f) => f({}, "/tmp"))
  check("every factory's spec name matches its tool", specs.every((s, i) => s.name === Object.keys(factories)[i]), specs.map((s) => s.name).join(","))

  // Canonical form: no $schema, no empty `required`, sorted keys
  const canon = (v) =>
    Array.isArray(v) ? v.map(canon)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort()
          .filter((k) => k !== "$schema" && !(k === "required" && Array.isArray(v[k]) && v[k].length === 0))
          .map((k) => [k, canon(v[k])]))
      : v
  const v1 = toV1Tools(specs)
  for (const spec of specs) {
    const fromZod = JSON.stringify(canon(z.toJSONSchema(z.object(v1[spec.name].args))))
    const fromSpec = JSON.stringify(canon(toJsonSchema(spec.args)))
    check(`${spec.name}: 1.x zod schema == 2.x JSON Schema`, fromZod === fromSpec, `${fromZod}\n  vs ${fromSpec}`)
    check(`${spec.name}: 1.x description is the spec's`, v1[spec.name].description === spec.description)
  }

  // The 1.x executor must pass args and the session ID through unchanged
  const prune = v1["memory_prune"]
  const out = await prune.execute({ page: "topics/does-not-exist.md" }, { sessionID: "ses_x" })
  check("1.x executor reaches the spec's execute()", out === "No page found at: topics/does-not-exist.md", out)
}

// ───────────────────────── summary ─────────────────────────
rmSync(wikiDir, { recursive: true, force: true })

console.log(`\n${"─".repeat(60)}`)
console.log(`${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.log("\nFAILURES:")
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(1)
}
console.log("all green")
