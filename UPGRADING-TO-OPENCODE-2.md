# Upgrading a local OpenCode install to 2.4.x (with opencode-memory)

For macOS and Linux machines where OpenCode runs directly (not in a container).
Tested 2026-12-06 with OpenCode 2.4.5, opencode-memory `a28fb32`, and
opencode-claude-auth 3.0.1. Takes about 15 minutes.

## What changes

- **The npm package changes.** OpenCode 2 is `@opencode/cli`. `opencode-ai` is
  still the 1.x line (1.19.6), so `npm update -g opencode-ai` never gets you to 2.x.
- **1.x plugins do not run on 2.x.** Both plugins below have 2.x builds:
  - opencode-memory: one build runs on both. Just update it.
  - opencode-claude-auth: 3.x is 2.x-only; 2.2.1 is the last 1.x build.
- **Sessions migrate.** On first start, 2.x copies your 1.x sessions into new
  tables, keeping their IDs. It runs in the background and takes about a minute.
  The wiki doesn't change, and sessions already distilled are not distilled again.
- **Claude sign-in is a one-time import.** On 2.x, OpenCode stores the Claude Code
  credential itself instead of the plugin reading it on every run.
- **Paths outside the project.** 1.x asked before touching them; 2.x allows them
  by default. Step 4 restores the 1.x behaviour.
- **Smaller differences.** `tui.json` is migrated once into `cli.json`, todos are
  off by default, and language servers (LSP) don't run.
  Full list: https://opencode.ai/docs/migrate-v1/

> **On 1.x and not upgrading yet?** Pin the auth plugin to
> `opencode-claude-auth@2.2.1`. An unpinned `opencode-claude-auth` now resolves to
> 3.0.1, which does not load on 1.x.

## 1. Note what you have

```bash
opencode --version             # expect 1.18.29 or newer
opencode debug paths           # note the "data" and "config" lines
which opencode                 # how 1.x was installed (npm, brew, curl)
```

## 2. Back up (this is your rollback)

Quit every OpenCode window first, so the session database is not in use.
Use the `config` and `data` paths from step 1. On most machines they are:

```bash
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p ~/opencode-backup-$TS
cp -a ~/.config/opencode      ~/opencode-backup-$TS/config
cp -a ~/.local/share/opencode ~/opencode-backup-$TS/data
echo ~/opencode-backup-$TS
```

The data folder can be several GB. Make sure the copy finished without errors.

## 3. Update opencode-memory (still on 1.x)

```bash
cd /path/to/opencode-memory
git pull
npm install
npm run build
git log --oneline -1           # a28fb32 or newer
```

Restart OpenCode 1.x once and run `memory_status`, to confirm the new build works
before changing anything else. It needs OpenCode 1.18.29 or newer. On older 1.x,
upgrade 1.x first, or stay on commit `7e335f9`.

## 4. Update the config for 2.x

Edit `~/.config/opencode/opencode.json`. Your original is in the backup. Change
only the plugin entries and add the `*` permission rule; leave everything else
(model, instructions, skills, MCP servers) as it is.

**Before (1.x):**
```json
{
  "plugin": [
    "opencode-claude-auth",
    ["file:///path/to/opencode-memory/dist/index.js", { "wikiDir": "/path/to/wiki" }]
  ]
}
```

**After (2.x):**
```json
{
  "plugins": [
    "opencode-claude-auth@3.0.1",
    { "package": "/path/to/opencode-memory", "options": { "wikiDir": "/path/to/wiki" } }
  ],
  "permission": {
    "external_directory": { "*": "ask" }
  }
}
```

- `plugin` becomes `plugins`.
- The memory plugin is the **directory** (no `file://`, no `/dist/index.js`).
  2.x skips plugin entries that point at a file.
- No `wikiDir` option? Use the plain string `"/path/to/opencode-memory"`; the
  wiki stays at `~/wiki`.
- If `external_directory` already has entries (for example
  `"/code/**": "allow"`), keep them **after** `"*": "ask"`. The more specific
  rules must come later to win.
- Don't use opencode-claude-auth? Leave it out, and skip step 6.

## 5. Install 2.x

Remove the 1.x install first, then install 2.x:

```bash
# if 1.x came from npm:
npm uninstall -g opencode-ai
npm install -g @opencode/cli@2.4.5

# or the official installer (replaces a curl-installed 1.x):
curl -fsSL https://opencode.ai/v2/install | bash

# or Homebrew (remove the 1.x formula first; check with: brew list | grep opencode)
brew install anomalyco/tap/opencode-v2
```

```bash
opencode --version             # opencode v2.4.5
```

## 6. Import the Claude Code sign-in (once)

Needs Claude Code installed and logged in (`claude` works in a terminal):

```bash
opencode plugin list           # wait until opencode-claude-auth 3.0.1 is listed
opencode auth login anthropic --method claude-code
opencode auth list             # should show: Anthropic  Claude Max: <you>  stored
```

If you see `Authentication method not found: claude-code`, the plugin is still
installing in the background on first start. Wait 30 seconds and run the login
again. Inside the TUI, the same import is `/connect`, then Anthropic, then
**Import Claude Code subscription**.

## 7. Check it worked

```bash
opencode plugin list                                   # claude-auth 3.0.1 and opencode-memory
opencode debug agents | grep -c opencode-memory-distiller   # 1 or more
```

Then start a session and ask: **"call memory_status"**.

- **First line:** `Wiki: <your wiki path>`.
- **Bootstrap sweep:** about the same number of sessions as before. If it reads
  low, the session migration is still running; check again in a minute.
- **Last actually injected:** more than 0, meaning the wiki index is reaching the
  model.

Do some real work in an interactive session. Roughly 30 minutes and 5,000
tokens later, `git -C <wiki path> log --oneline -3` should show a
`memory: janitor harvest` commit.

## Rollback to 1.x

```bash
# 1. remove 2.x (use whichever matches step 5)
npm uninstall -g @opencode/cli            # or: brew uninstall opencode-v2

# 2. restore the backup (set the 2.x state aside, don't delete it yet)
mv ~/.config/opencode      ~/.config/opencode.2x-$(date +%s)
mv ~/.local/share/opencode ~/.local/share/opencode.2x-$(date +%s)
cp -a ~/opencode-backup-<TS>/config ~/.config/opencode
cp -a ~/opencode-backup-<TS>/data   ~/.local/share/opencode

# 3. reinstall 1.x
npm install -g opencode-ai@1.19.6         # or the version from step 1
opencode --version
```

- The restored config is your original 1.x one. If it says
  `"opencode-claude-auth"` without a version, change it to
  `"opencode-claude-auth@2.2.1"`.
- The updated opencode-memory keeps working on 1.x; no change is needed there.
- Sessions created while on 2.x stay in the set-aside folder and won't show up in
  1.x. Wiki pages written under 2.x stay in the wiki.

## Known 2.x behaviour (not problems)

- `opencode run` one-shots end before the memory janitor can harvest them. The
  next `memory_bootstrap` picks them up.
- The janitor's background sessions show up as archived
  **"memory: distillation"** sessions. They run as a hidden agent with no tools.
- `opencode auth list` may also show an old "Anthropic OAuth" entry migrated from
  1.x. It's harmless.
