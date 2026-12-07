<h1 align="center">harness-sync-starter</h1>

<p align="center">
  <strong>Sync skills, MCP servers, subagents, and commands across AI coding harnesses.</strong><br>
  Install a tool once in Claude Code, Codex, OpenCode, or Antigravity and make it available in the others.
</p>

<p align="center">
  <a href="#the-problem">The problem</a> ·
  <a href="#features">Features</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#run-it-locally">Run it locally</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white" alt="Requires Node.js 18 or newer">
  <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/harnesses-Claude%20%7C%20Codex%20%7C%20OpenCode%20%7C%20AGY-111827" alt="Supports Claude Code, Codex, OpenCode, and Antigravity">
</p>

## The problem

Developers who use multiple AI coding harnesses install the same skills, MCP servers, subagents, and slash commands in each tool by hand. Each harness stores files in a different folder and uses a different configuration format. Keeping those copies aligned takes time and creates drift.

`harness-sync-starter` scans your installed harnesses, converts or links each item into the target formats, and tracks everything it creates in `~/.harness-sync/state.json`. It gives new users a clean starting point with zero personal configuration and zero npm dependencies.

## Quick example

Preview every change before you write any files, then run the sync and review page:

```sh
node harness-sync.mjs sync --dry-run
node harness-sync.mjs sync
node harness-sync.mjs review
node harness-sync.mjs status
```

## Features

- **Automatic harness discovery.** Scans Claude Code, Codex, OpenCode, Antigravity (AGY), `~/.agents/skills`, and any `~/.<tool>/skills` or `~/.config/<tool>/skills` folder.
- **Adapted Claude skills.** Copies Claude Code skills into a shared cache at `~/.harness-sync/adapted` and links other harnesses to that copy. Each copy references [runtime-mappings.md](runtime-mappings.md) to translate Claude-specific tools.
- **Per-item and per-harness modes.** Set each item to `always` (global), `session` (on demand via `run` or `project`), or `off`. MCP servers default to `session` so unused tools do not fill your context window.
- **Local browser review page.** Run `node harness-sync.mjs review` to open [review.html](review.html) on `127.0.0.1`. Approve or reject pending items, switch modes, and inspect per-harness compatibility verdicts.
- **Antigravity context-budget index.** Generates `skills.json` for AGY, plus `~/.harness-sync/skills-index.md` and a small AGY plugin rule (`rules/skills-index.md`). Skills trimmed by AGY's context budget stay searchable.
- **Safe, reversible writes.** Leaves original files in place and marks generated copies with `harness-sync:generated` or `.harness-sync.json`. Backs up replaced real copies in Codex and AGY so you can restore them.
- **Zero dependencies.** Runs directly on Node.js 18 or newer with no `npm install` step.

## How it works

```mermaid
flowchart LR
    A["Installed harnesses"] --> B["Scan and deduplicate"]
    B --> C["Check mode and compatibility"]
    C --> D["Adapt Claude skills"]
    C --> E["Convert agents, commands, MCP"]
    D --> F["Link or write to targets"]
    E --> F
    F --> G["Save state.json and sync.log"]
```

1. **Scan installed harnesses.** The script reads skills, MCP servers, subagents, and commands from each detected harness.
2. **Deduplicate by priority.** When two harnesses share a name, the first harness in this order wins: Claude, `~/.agents`, Codex, OpenCode, other tools, AGY.
3. **Check mode and compatibility.** New items found on the first run wait in `pending` state until you approve them. Incompatible items get a `won't work` verdict and do not install on that target.
4. **Adapt and convert.** Claude skills copy into `~/.harness-sync/adapted`. Agents, commands, and MCP entries convert into each target harness's format.
5. **Write targets and record state.** The script creates folder links or target files and records every managed path in `~/.harness-sync/state.json`.

### What goes where

| Kind | Read from | Written to |
|---|---|---|
| Skills | `~/.claude/skills` (and enabled Claude plugins), `~/.agents/skills`, `~/.codex/skills`, `~/.config/opencode/skills`, AGY `skills/` and plugins, any `~/.<tool>/skills` | A link in each harness's skills folder. AGY receives `skills.json`, `~/.harness-sync/skills-index.md`, and `rules/skills-index.md`. |
| MCP servers | Claude user config and plugins, `codex mcp list`, `opencode.jsonc`, AGY `mcp_config.json` files | `claude mcp add-json -s user`, `codex mcp add`, `~/.config/opencode/opencode.json`, and `~/.gemini/config/mcp_config.json`. |
| Subagents | `~/.claude/agents` and plugin agents, OpenCode `agents/`, AGY plugin `agents/` | Converted Markdown files with a `harness-sync:generated` marker. |
| Commands | `~/.claude/commands` and plugin commands, OpenCode `commands/`, `~/.gemini/commands/*.toml` | Converted files with `$ARGUMENTS` and `{{args}}` translated. |

## Modes and compatibility

| Mode | Effect |
|---|---|
| `always` | Installs the item globally in each compatible harness. Default for skills, agents, and commands. |
| `session` | Keeps the item out of global configs. Loads it only through `run` or `project`. Default for MCP servers. |
| `off` | Leaves the item only in the harness where you installed it. |

The review page assigns a compatibility verdict to each target harness:

- **`won't work`:** Blocked on that harness. Applies to Claude-only skills (`CLAUDE_ONLY`), SSE or header-authenticated MCP servers in Codex, skills that fail Codex validation, and invalid AGY MCP JSON files.
- **`needs care`:** Installs with a warning. Applies to items that reference Claude-only tools or subagents with tool limits.

## Run it locally

### Prerequisites

- Node.js 18 or newer
- One or more supported AI coding harnesses installed on your machine

### Preview and run a sync

1. Clone this repository.
   ```sh
   git clone https://github.com/mcjakey1/harness-sync-starter.git
   cd harness-sync-starter
   ```
2. Run a dry run to preview every planned change without modifying files.
   ```sh
   node harness-sync.mjs sync --dry-run
   ```
3. Run the first sync pass.
   ```sh
   node harness-sync.mjs sync
   ```
4. Open the local review page in your browser to approve pending items and choose modes.
   ```sh
   node harness-sync.mjs review
   ```
5. Run `sync` again after you finish reviewing items.
   ```sh
   node harness-sync.mjs sync
   ```
6. Check synced counts and pending items at any time.
   ```sh
   node harness-sync.mjs status
   ```

### Use session items and scheduled sync

```sh
node harness-sync.mjs sync --check                          # re-ask Codex which skills load
node harness-sync.mjs run claude                            # start Claude with all session items
node harness-sync.mjs run codex --with my-mcp -- --model x  # pass specific session MCPs and extra args
node harness-sync.mjs project . --add my-mcp,tdd            # enable items in one project folder
node harness-sync.mjs project . --remove my-mcp             # remove project-scoped items
node harness-sync.mjs install-task                          # Windows: run sync every 10 minutes
node harness-sync.mjs uninstall-task                        # Windows: remove the scheduled task
```

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `HARNESS_SYNC_HOME` | `~/.harness-sync` | Folder for `state.json`, `sync.log`, `skills-index.md`, and `adapted/`. |
| `HARNESS_SYNC_AGY_PLUGIN` | `~/.gemini/config/plugins/harness-sync` | AGY plugin folder for `skills.json`, agents, and `rules/skills-index.md`. |
| `HARNESS_SYNC_PORT` | `0` (random free port) | Local `127.0.0.1` port for the `review` web server. |
| `HARNESS_SYNC_NO_OPEN` | unset | Set any non-empty value to stop `review` from opening a browser tab. |

## Architecture and limits

### Repository layout

| File | Responsibility |
|---|---|
| [harness-sync.mjs](harness-sync.mjs) | Main CLI: discovery, compatibility checks, syncing, project scoping, and review server. |
| [review.html](review.html) | Browser UI served by `node harness-sync.mjs review` to approve items and configure modes. |
| [runtime-mappings.md](runtime-mappings.md) | Translation reference attached to adapted Claude Code skills for other harnesses. |

### Safety rules and limits

- **Originals stay untouched.** The script changes or deletes only files and links recorded in `~/.harness-sync/state.json`.
- **Existing target items win.** The script never overwrites a native MCP server, agent, or command in a target harness.
- **Skip invalid configs.** The script leaves unparseable config files untouched.
- **Project mode stays out of git.** `project --add` never edits git-tracked config files and adds created paths to `.git/info/exclude`.
- **Non-portable features.** Hooks, Claude Code workflow scripts, and `claude.ai` connectors work only in Claude Code.
- **Per-launch limits.** `run` supports Claude (`--plugin-dir`) and Codex (`-c mcp_servers...`). OpenCode and AGY use `project` instead.
- **Scheduled tasks.** `install-task` and `uninstall-task` use Windows Task Scheduler (`schtasks`). On macOS or Linux, schedule `node harness-sync.mjs sync` with `cron` or `launchd`.
