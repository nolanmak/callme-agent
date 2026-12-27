# callme-agent

Let a coding agent (Claude Code, Codex, Google Antigravity) phone you over Twilio, talk a question
through, and get the answers back into its work.

Status: working, early. The daemon, CLI, both voice layers, mid-call questions, the MCP adapter and the
agent skill are built and tested against fakes. One live call (2026-12-14, OpenAI Realtime) connected
end to end and recorded an answer; it was choppy because of background noise, which has since been
fixed but not yet heard on another call. Live calls with `voice = "relay"`, a mid-call question, and
Codex or Antigravity as the caller are still to do. The design is in [`docs/SPEC.md`](docs/SPEC.md).

- CLI first: agents run `callme-agent call | await | reply | end | result` from the shell, so
  nothing runs between calls. An optional MCP adapter (`callme-agent mcp`) exists for agents without
  a shell.
- One small daemon per machine, started on demand by launchd or systemd, owns the Twilio
  connection and the call limits.
- Voice runs through Twilio ConversationRelay plus a fast LLM, or through OpenAI Realtime.
- The only number it can call is the owner's, from local config. Agents can't pass a number.

## Privacy

Phone numbers, call transcripts and Twilio credentials never belong in this repo. `.gitignore`
blocks local config, databases, audio and logs. `.gitleaks.toml` adds rules for real-looking phone
numbers and Twilio SIDs and tokens, and CI checks that those rules keep working. In tests and docs,
use the fictional `+1 555-555-01xx` numbers.

## Install

```sh
npm install -g github:nolanmak/callme-agent
callme-agent setup --install-skill   # interactive: config (0600), Tailscale Funnel, launchd/systemd unit, Claude Code skill
```

Prerequisites: a Twilio account with a voice-capable number (enable ConversationRelay for
`voice = "relay"`), an Anthropic key (relay) or an OpenAI key (`voice = "realtime"`), and Tailscale
Funnel enabled for the machine. Re-run `setup` after upgrading Node or callme-agent.

## Using it from each agent

The CLI is the default: nothing runs until an agent calls it. Each agent learns it from
[`skill/SKILL.md`](skill/SKILL.md) (Claude Code) or [`skill/AGENTS.md`](skill/AGENTS.md) (Codex,
Antigravity). Allow only the agent commands, never `setup`, `enable` or `disable`.

All three sandboxes block the daemon's Unix socket (the CLI exits 20, `daemon_unreachable`).
Measured 2026-12-12:

| Agent | Unsandboxed | Sandboxed |
|---|---|---|
| **Claude Code** | CLI works. Allow `Bash(callme-agent call:*)`, `await`, `reply`, `end`, `result`. | Add the socket directory to `sandbox.network.allowUnixSockets` in settings (macOS: `~/Library/Application Support/callme-agent`). |
| **Codex** | CLI works. | `workspace-write` blocks the socket; use the MCP adapter (below). |
| **Antigravity** (`agy`) | CLI works. | `--sandbox` blocks the socket; use the MCP adapter (below). |

### MCP adapter (optional)

```sh
# Codex: ~/.codex/config.toml
[mcp_servers.callme-agent]
command = "callme-agent"
args = ["mcp"]
tool_timeout_sec = 60
[mcp_servers.callme-agent.tools.call_owner]
approval_mode = "approve"
# …repeat approval_mode for await_call, reply, end_call, get_result

# Antigravity
agy mcp add callme-agent callme-agent mcp

# Claude Code
claude mcp add callme-agent -- callme-agent mcp
```

The adapter is a separate process per agent session, so only use it where the CLI is blocked.
