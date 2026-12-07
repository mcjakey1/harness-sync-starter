# Runtime mappings for skills written for Claude Code

harness-sync gives other harnesses a copy of each Claude Code skill. This page translates the Claude-specific parts of
those instructions. Domain knowledge, product APIs and code examples keep their meaning; a skill whose subject is
Claude itself (its API, its configuration) is still about Claude.

## Tools

- **Read / Write / Edit / Glob / Grep / Bash**: use this harness's file tools and shell. Check which shell the machine
  uses (PowerShell on Windows) and translate commands before running them.
- **Skill**: open the named skill's SKILL.md from this harness's skill list. `plugin:name` means the skill `name`.
- **AskUserQuestion**: use this harness's question tool if it has one; otherwise ask in the conversation.
- **TodoWrite / TaskCreate / TaskUpdate**: use a plan or todo tool if there is one, otherwise keep a short plan in the chat.
- **Agent / Task / subagent_type**: delegate with this harness's subagent feature when delegation is allowed, giving
  the role, scope and expected output. If there is none, do the work yourself.
- **WebSearch / WebFetch**: use the available web tools and cite real URLs.
- **`mcp__server__tool` names**: these are Claude's names for MCP tools. Use the same server's tool here if it is
  connected. A tool name in a skill does not install or authorize a server.
- **EnterPlanMode / ExitPlanMode**: present the plan in the chat and wait for approval.

## Paths and variables

- Resolve scripts and assets relative to the skill's own folder.
- `$ARGUMENTS` means the user's arguments for this request; it is not expanded automatically.
- `${CLAUDE_SKILL_DIR}` and `${CLAUDE_PLUGIN_ROOT}` mean the skill's folder; they are not set as environment variables here.
- Write results to the user's workspace, never into the skill folder.

## Behaviour

Follow the user's instructions and this harness's rules first. Claude-specific settings files, hooks and slash
commands mentioned in a skill exist only in Claude Code; skip those steps or tell the user they need Claude Code.
