# harness-sync

Install a skill, MCP server, subagent or slash command in one AI coding harness, and it reaches the others.
Works with Claude Code, Codex, OpenCode and Antigravity (AGY). Any other tool with a `~/.<name>/skills` or
`~/.config/<name>/skills` folder gets skills automatically. Each item has a mode per harness: **always**
(installed globally), **session** (only when you start a session with it), or **off**.

No dependencies. Needs Node 18 or newer.

## Quick start

1. Install **Node.js 18+** (no `npm install` needed — zero dependencies).
2. Clone this repo:
   ```sh
   git clone https://github.com/mcjakey1/harness-sync-starter.git
   cd harness-sync-starter
   ```
3. Preview what will sync across your installed AI harnesses (Claude Code, Codex, OpenCode, Antigravity, etc.):
   ```sh
   node harness-sync.mjs sync --dry-run
   ```
4. Run your first sync, then open the review page to approve or toggle items per harness:
   ```sh
   node harness-sync.mjs sync
   node harness-sync.mjs review
   ```

## Commands

```sh
node harness-sync.mjs sync --dry-run          # show what would change
node harness-sync.mjs sync                    # one pass (add --check to re-ask Codex which skills load)
node harness-sync.mjs review                  # page: approve items, pick modes, see compatibility
node harness-sync.mjs status                  # pending items, session items, synced counts
node harness-sync.mjs run claude              # start Claude with every session item
node harness-sync.mjs run codex --with my-mcp -- --model x   # pick items; args after -- go to the harness
node harness-sync.mjs project . --add my-mcp,tdd # switch items on in one project folder
node harness-sync.mjs project . --remove my-mcp
node harness-sync.mjs install-task            # Windows: run sync every 10 minutes, hidden
node harness-sync.mjs uninstall-task
```

## Modes

| Mode | Effect |
|---|---|
| always | Installed in the harness's global folder or config. Default for skills, agents and commands. |
| session | Not installed globally. Available through `run` (per launch) or `project` (per folder). Default for MCP servers, because every server's tools load into every session. |
| off | Stays only in the harness where you installed it. |

Set a mode for all harnesses or override it for one harness on the review page. Modes apply to the copies this tool
makes. An item you installed natively in a harness stays there in every mode.

**Per launch** (`run`): Claude gets a temporary plugin (`--plugin-dir`) carrying skills, agents, commands and MCP
servers. Codex gets MCP servers through `-c mcp_servers.<name>...`. OpenCode and AGY have no per-launch switch, so use
`project` for them.

**Per project** (`project`): skills are linked into `.claude/skills` (Claude, OpenCode) and `.agents/skills` (Codex,
OpenCode). MCP servers go into `.mcp.json` (Claude), `opencode.json` (OpenCode) and a marked block in
`.codex/config.toml` (Codex; it reads project config only in folders you have trusted in Codex). The tool adds only
what that harness lacks globally. It changes only the entries it added, never writes into a config file that git tracks, and keeps the files
it creates out of git with the repository's `info/exclude` (worktrees and subfolders included). `--remove` undoes everything, including the folders it created.

## Compatibility

Each item gets a verdict per harness, shown on the review page:

- **won't work**: blocked and never installed there. Examples: skills that need claude.ai or Claude Code
  features (`CLAUDE_ONLY`), SSE or header-authenticated MCP servers for Codex, skills Codex reports it cannot load,
  and an AGY MCP config file that does not parse.
- **needs care**: installed, with a warning. Examples: skills, agents and commands that mention Claude-only tools,
  and agents with tool limits. Copies cannot keep tool limits, so those agents wait for your approval.

Claude skills reach other harnesses as **adapted copies**: one shared copy per skill in `~/.harness-sync/adapted`,
refreshed when the original changes, with one added line that points to `runtime-mappings.md`. That page maps
Claude tools (Agent, AskUserQuestion, TodoWrite and others) to their equivalents. Other harnesses link to the
copy, never to your originals, so a harness that writes into its skills folder can only overwrite a copy.

## What goes where

| Kind | Read from | Written to |
|---|---|---|
| Skills | `~/.claude/skills` (+ enabled Claude plugins, claude.ai synced skills), `~/.agents/skills`, `~/.codex/skills`, `~/.config/opencode/skills`, AGY `skills/` and plugins, any `~/.<tool>/skills` | A link in each harness's skills folder. AGY ignores links, so it gets a generated `skills.json`, plus `~/.harness-sync/skills-index.md` referenced by a small AGY plugin rule (`rules/skills-index.md`) so skills trimmed by AGY's context budget stay discoverable. |
| MCP servers | Claude user config and plugins, `codex mcp list`, `opencode.jsonc`, AGY `mcp_config.json` files | `claude mcp add-json -s user`, `codex mcp add`, a tool-owned `~/.config/opencode/opencode.json` (OpenCode merges it), and entries in AGY's `~/.gemini/config/mcp_config.json` (the file the `agy` CLI loads; plugin-folder MCP files are not relied on). |
| Subagents | `~/.claude/agents` and plugin agents, OpenCode `agents/`, AGY plugin `agents/` | Converted to each format, with a marker line. |
| Commands | `~/.claude/commands` and plugin commands, OpenCode `commands/`, `~/.gemini/commands/*.toml` | Converted to each format. `$ARGUMENTS` and `{{args}}` are translated. |

When two harnesses have an item with the same name, the first one in this order wins:
Claude, `~/.agents`, Codex, OpenCode, other tools, AGY.

After a sync that changed OpenCode items, the tool reloads OpenCode's background server (`opencode reload`),
because it caches commands and agents.

## Safety rules

- The original stays where you installed it. Copies carry a marker (`harness-sync:generated` or
  `.harness-sync.json`) and are never read back as originals.
- The tool only changes or deletes what it created, as recorded in `~/.harness-sync/state.json`. It removes links
  with a plain rmdir. Before it deletes a folder of its own, it unlinks every link inside it first.
- Exception: when Codex or AGY have an old real copy of a skill that Claude provides and the skill is deployed
  there, the copy moves to `~/.codex/skill-backups/harness-sync/` (or `~/.gemini/skills-backup/`). It comes back
  automatically if you switch the skill to session or off for that harness. If the harness re-creates the copy
  itself, the tool leaves it alone.
- An existing item in a target always wins. An MCP server, agent or command that a harness already has under
  that name is never overwritten.
- Config files that do not parse are skipped, not rewritten.

## Review

On the first run, items that other harnesses already had are marked *pending*. Approve or reject them on the review
page. Everything that appears after the first run is approved automatically and follows its kind's default mode.
Rejecting an item removes the copies this tool made.

## Not portable

Hooks, Claude Code Workflow scripts and claude.ai connectors exist only in Claude. OpenCode reads
`~/.claude/skills` directly, so it sees your own Claude skills unadapted.

## Files outside the repo

`~/.harness-sync/state.json` (decisions, modes, ownership, projects), `sync.log`, `adapted/` (skill copies),
`session/` (the temporary Claude plugin) and `backups/`. Set `HARNESS_SYNC_HOME` to use another folder, for example
for a dry run with fresh state.
