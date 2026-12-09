# callme-agent

Let a coding agent (Claude Code, Codex, Google Antigravity) phone you over Twilio, talk a question
through, and get the answers back into its work.

Status: design. Nothing is built yet. The spec is in [`docs/SPEC.md`](docs/SPEC.md), and the build
stages are tracked as issues.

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
