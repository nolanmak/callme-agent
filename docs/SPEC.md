# Spec: `callme-agent`, a phone-call tool for coding agents (Claude Code, Codex, Antigravity)

Status: **draft v1, still being interrogated. Not ready for handoff.** 2026-12-08.
Not audited yet: Passes A, B and C (spec-interrogation) run before handoff.
Name: `callme-agent` (D13). Repo: https://github.com/nolanmak/callme-agent

## 1. Problem

A coding agent working on the owner's machine (Claude Code, Codex CLI, Google Antigravity) sometimes
needs a human decision or wants to report something, and the owner isn't at the keyboard. It should be
able to phone him, talk it through, and get the outcome back into its work.

This is a **standalone, open-sourceable** tool. Anyone with a Twilio account can run it with no
Jarvis. Jarvis is an *optional* backend that a user can plug in (over Tailscale) to get Jarvis's
voice stack and call limits instead of the built-in ones.

## 2. Prior art: [Jarvis](https://github.com/Ship-Systems/Jarvis) (`crates/augmentagent-phone`, read 2026-12-08)

What this tool borrows *as design*, not as code dependencies:

- Agent tools never take a phone number. The destination comes from trusted configuration only.
- Durable call state, one active call, 3 attempts per 10 minutes, a daily cap, maximum duration,
  quiet hours (`22:00-08:00`), and a watchdog that hangs up stuck calls. "Never redial an uncertain
  create."
- Twilio callback signatures are verified against the configured public origin, never against
  forwarded headers.
- Voice runs as a fast layer (gpt-live-1 or ConversationRelay) while heavy thinking is delegated
  asynchronously. That is the model for D1 here.
- Jarvis's agent tool `phone-tool` is a stdio MCP server with `call_owner`, `phone_status` and
  `phone_hangup`, reached through a private Unix socket.

Jarvis's phone qualification is incomplete according to its own docs. Nothing here depends on it
except the optional Jarvis backend (D9).

## 3. Shape

```
Agent session (Claude Code / Codex / Antigravity)
   ├─ default: shell → `callme-agent call|await|reply|end|result`  (runs only when invoked, D16)
   └─ optional: stdio MCP adapter `callme-agent mcp`                (same API, for sandboxed / no-shell agents)
                     │ local Unix socket (socket-activated, D3)
                     ▼
         daemon (one per machine, on demand, exits when idle) ── Backend interface (D9)
                           ├─ StandaloneBackend (default):
                           │    Twilio REST dial → owner number
                           │    HTTPS + WSS listener ◄── public ingress (D5) ◄── Twilio
                           │    voice layer (D4) seeded with the brief
                           │    per-call event log (SQLite)
                           └─ JarvisBackend (later): forwards the same API over
                                Tailscale/SSH to Jarvis's phone-tool
```

## 4. Decisions

- **D1 — The call's brain is a briefed call with async escalation.** Decided by the maintainer
  2026-12-08. The agent hands over a brief and questions, and the voice layer runs the call. A
  question the brief can't answer is queued to the agent, which answers with `reply`, and the voice
  layer speaks the answer. Rejected: briefed-only (no new questions mid-call) and handing the call to
  another agent's brain (it lacks the calling agent's context).
- **D2 — Standalone first, Jarvis optional.** Decided by the maintainer 2026-12-08. Why: open source, and
  usable from any session without Jarvis running. Cost: the standalone tool re-implements the safety
  limits in D7. They stay a small, testable module, not Jarvis's full machinery.
- **D3 — One daemon per machine, started on demand by the OS, exiting when idle.** The daemon
  owns the Twilio listener, the active-call lock, the event log and the D7 limits. Clients (the CLI
  and the optional MCP adapter) are thin and do no work. It starts through **socket activation**
  (macOS launchd `Sockets` LaunchAgent, Linux systemd `.socket` user unit), which `callme-agent setup`
  installs. It exits after 10 minutes with no active call and no unread results; results persist in
  SQLite, so `get_result` still works after a restart. Why:
  - The lock is structural: only one process can place calls, so two sessions can't ring at once.
  - There's no idle cost, because nothing runs between calls.
  - **It runs outside any agent sandbox.** A daemon spawned from a sandboxed shell (Codex
    `workspace-write` with network off, or Claude Code's sandbox) would inherit that sandbox and
    couldn't reach Twilio. With launchd or systemd as the parent, it never does.
  - The public Funnel route is needed only while a call is live. Whether `callme-agent` toggles it per call
    or leaves it static is T8.
- **D4 — Two voice layers ship in v1 behind one `VoiceLayer` interface.** Decided by the maintainer
  2026-12-08. Config `voice = "relay" | "realtime"`, with `relay` as the default.
  - `relay`: Twilio ConversationRelay does speech-to-text and text-to-speech. The daemon exchanges
    text over a WebSocket with a pluggable fast LLM (default Claude Haiku; provider and model are
    configurable).
  - `realtime`: Twilio Media Streams (μ-law 8 kHz) bridged to the OpenAI Realtime API. The model is
    configurable: `gpt-realtime` by default, or `gpt-live-1` where the account has it, as Jarvis
    does.
  - **The interface is what both must provide.** Each layer gets the same system prompt, built from
    the brief, and the same single tool, `ask_agent(question)`, which is how D1 escalation enters
    the call. Each emits the same events (`utterance`, `question`, `ended`) and accepts
    `speak(text)` for `reply`. Escalation, limits and the event log live *outside* the voice layer,
    so they're written once. A shared contract test suite runs against both layers with scripted
    fakes.
  - Cost: stage 1 is bigger. Barge-in and interruption are each layer's own job (Relay handles it
    natively, Realtime needs `clear` plus truncation). They aren't part of the shared interface.
- **D5 — Public ingress is pluggable, and nothing is exposed by default.** Twilio must reach an
  HTTPS and WSS URL. Config `public_url` plus a helper for **Tailscale Funnel** (the maintainer's default,
  `tailscale funnel 8879`), cloudflared and ngrok. Only `/twilio/*` paths are served publicly. The
  daemon's control socket is never on the network. Signatures are verified against `public_url`.
- **D6 — Owner and destination live only in config.** `owner_phone` is in `~/.config/callme-agent/
  config.toml`, and no tool schema accepts a number (structural). One owner per daemon. No
  verification ceremony, because the config file is the trusted operator. Multi-owner is a non-goal.
- **D7 — Built-in limits, ported from the Jarvis rules:** one active call; 3 dial attempts per 10
  minutes; a daily minutes cap (default 30); a maximum call duration (default 15 minutes, also set
  as Twilio `timeLimit` so the cap holds even if the daemon dies); quiet hours **off by default** (D14); never redialing an uncertain create; marking active calls
  stopped and hanging them up on startup.
- **D8 — Async tool contract** (Codex's default `tool_timeout_sec` is 60 s, and calls last minutes):
  - `call_owner({request_id, reason, brief, questions[]})` → `{call_id, state}` immediately.
    `request_id` makes retries idempotent.
  - `await_call({call_id, cursor?, wait_secs ≤ 45})` long-polls → `{state, events[], cursor}`.
    The events are `ringing | answered | voicemail | question | utterance | ended`.
  - `reply({call_id, question_id, text})` → the answer is spoken on the call.
  - `end_call({call_id})`.
  - `get_result({call_id})` → `{outcome, answers[{question, answer, status}], transcript,
    duration_s}`.
  - **Escalation liveness:** the agent keeps calling `await_call` until `ended`. If a question gets
    no reply within 60 s, or the agent hasn't polled for 60 s, the voice layer says the agent will
    follow up in chat, and the question is recorded as `status: "unanswered"`. The call continues.
  - **Busy or limited returns a typed error and is never queued:** `busy`, `quiet_hours` (only
    when quiet hours are configured), `rate_limited{retry_after}`, `daily_cap`, `not_configured`, `unanswered`, `voicemail`. Why: a
    queued call rings hours later about work that's already stale.
- **D9 — `Backend` interface; Jarvis is a later adapter.** The daemon API (D8) is the contract.
  `StandaloneBackend` implements it with D4, D5 and D7. `JarvisBackend` forwards the same calls to
  Jarvis over Tailscale (SSH to `phone-tool`). It needs Jarvis-side work: an `agent` origin, brief
  injection, and escalation events (Jarvis issue, T6). Stage 1 must keep the API backend-neutral:
  no Twilio SIDs in tool results, only `call_id`.
- **D10 — Secrets never go in the repo.** Twilio SID, auth token and the LLM key come from the
  environment or an OS keychain entry, or from `config.toml` outside the repo with mode `0600`.
  The repo ships `config.example.toml` only. An operator who already runs Jarvis can copy
  `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_PHONE_NUMBER` from Jarvis's service
  environment into the local config, never into git. CI runs gitleaks with custom rules (D17).
- **D12 — TypeScript on Node LTS, published to npm (`npx callme-agent`), using the official
  `@modelcontextprotocol/sdk`.** Decided by the maintainer 2026-12-08. Why: this is how most MCP servers
  install, and it is the lowest-friction setup for all three clients. Tests use the repo's chosen
  runner (vitest); Node CI gets the sfw step from the security baseline.
- **D13 — Name `callme-agent`: one npm package and one binary, CLI first, with an MCP
  adapter (D16).** Decided by the maintainer 2026-12-08. Commands: `call`, `await`, `reply`, `end`,
  `result` (the agent API, D8), plus `mcp` (the optional stdio adapter), `daemon` (run by
  launchd/systemd, D3), `setup` (config, socket-activation unit, Funnel), `disable`/`enable` and
  `status`. License MIT. Public repo `nolanmak/callme-agent`.
- **D14 — No time-of-day restriction by default, and no `urgent` flag.** Decided by the maintainer
  2026-12-08. An agent can ring at any hour. `quiet_hours = "HH:MM-HH:MM"` exists as opt-in
  config for OSS users and is off unless set. When set, it returns `quiet_hours` and never queues.
  Why: the owner prefers being reachable over being protected from night calls. The other D7
  limits are what bound abuse (see R1).
- **D15 — Voicemail detection is on.** Decided by the maintainer 2026-12-08. Twilio AMD runs on every
  dial (`machineDetection=Enable`). A `machine_*` result hangs up without leaving the brief,
  because the brief may be private, and emits `voicemail`. The call then ends with outcome
  `voicemail` and counts as one dial attempt. Cost: about 2–4 s of silence at pickup. Only an AMD
  `human` result (or `unknown`, see R2) starts the voice layer.
- **D16 — The primary interface is a CLI plus an agent skill. MCP is an optional adapter over the
  same daemon API.** Decided 2026-12-08 after the maintainer questioned the cost of MCP.
  Measured on the maintainer's Mac that day: **99 MCP server processes were resident, about 1.66 GB of RSS**. Every
  stdio MCP server is spawned once per agent session and lives for the whole session, used or not.
  A bare idle Node process is about 37 MB, so a Node MCP shim would add roughly 40–60 MB *per open
  session*. Every session would also carry the tool schemas in context. A CLI costs nothing until
  an agent runs it.
  - CLI: `callme-agent call --reason … --brief-file … --question …` prints `{call_id}` as JSON.
    `callme-agent await <id> [--cursor c] [--wait 45]`, `callme-agent reply <id> <qid> "<text>"`,
    `callme-agent end <id>` and `callme-agent result <id>` cover the rest. All output is JSON on stdout, with
    exit codes per D8 error type. The commands map one-to-one onto the D8 tools, and D8 stays the
    single contract.
  - Agents learn it through a shipped `SKILL.md` (Claude Code), an `AGENTS.md` snippet (Codex), and
    the same snippet in Antigravity's rules. This is a *discipline*: an agent that never read the
    note won't know the tool exists. MCP's self-describing schema is the structural alternative,
    and that's why the adapter still ships.
  - Use the MCP adapter (`callme-agent mcp`) when the agent has no shell, or when the sandbox blocks the
    CLI from reaching the daemon socket (T9).
  - What the CLI loses compared with MCP: per-tool permission grants (with a shell, approval covers
    a command pattern such as `Bash(callme-agent:*)` instead), and schema discovery. Both are acceptable
    for the maintainer's setup.
- **D17 — Owner PII and call content are kept out of the repo by structure, not convention.**
  Phone numbers, transcripts, recordings, the event log and Twilio credentials are PII or secrets.
  - `.gitignore` blocks local config, `.env*`, databases, audio, transcripts, logs, tunnel
    configs and agent-local settings. Only `*.example` files are tracked.
  - `.gitleaks.toml` adds rules for real-looking E.164 numbers, Twilio Account SIDs and auth
    tokens on top of the defaults. Fixtures and docs must use the fictional
    `+1 NXX 555-0100..0199` range and placeholder SIDs (`ACxxxx…`), which the rules allow.
    `scripts/test-gitleaks-rules.sh` pins this in CI (`gitleaks-rules` job), so weakening a rule
    fails the build.
  - Runtime: logs and error messages never contain the owner's number (masked to the last 2
    digits), the brief, or transcript text. Debug output follows the same rule. Call content
    lives only in the daemon's local SQLite under the user's state directory (mode `0600`).
  - Accepted gap: gitleaks can't recognize a phone number written in a non-E.164 format, such
    as `(415) 867-5309`. Code review covers that.
- **D11 — Share Jarvis's Twilio number for outbound only.** Outbound calls carry per-call callback
  URLs, so `callme-agent` never touches the number's inbound webhook, which stays with Jarvis. See R3.

## 5. Non-goals

- Calling anyone but the configured owner. Inbound calls. SMS. Multiple owners per daemon.
- Live audio into the coding agent. The agent sees text events only.
- Tools for the voice layer (no web, no shell). It knows only the brief plus `reply` text.
- A hosted or multi-tenant service.

## 6. Accepted risks

- **R1 — An agent places a call by its own decision, possibly after prompt injection.** The worst
  case is an unwanted call plus cost. Controls: D6 (owner-only destination), D7 limits, and a
  `callme-agent disable` kill switch. With D14 there is no night-time block, so a looping or
  injected agent can ring at 3 a.m. The cap on that is 3 dials per 10 minutes plus the daily cap. This ends if an unwanted call happens, and then an opt-in "confirm
  in terminal before dialing" mode gets added.
- **R2 — What's said on the call returns to the agent as instructions.** The answering party is
  assumed to be the owner, because the call goes out to the configured number. D15 hangs up on detected
  machines. AMD `unknown` is treated as a human (a false positive costs one confused voicemail;
  a false negative would drop real calls). Shared phones and someone else answering are accepted.
- **R3 — `callme-agent` and Jarvis keep separate limits on the shared number**, so both can ring the owner
  at the same moment, and their rate limits don't add up. This is accepted for a single user. It
  goes away under the JarvisBackend, or with a second Twilio number (about $1.15/month) if it
  becomes annoying.

## 7. Glossary

- **owner**: the one person `callme-agent` may call, set in config. This is the same idea as Jarvis's
  owner but a separate store, and they aren't linked.
- **backend**: where calls are actually placed (Standalone or Jarvis). Not the voice layer.
- **voice layer**: what speaks and listens on the call (ConversationRelay plus an LLM, or Realtime).

## 8. Open threads

| # | Question | Blocks | Owner / trigger |
|---|---|---|---|
| T1 | ~~Voice layer~~ Resolved as D4: both ship, `relay` is the default. | — | — |
| T2 | ~~Language~~ Resolved as D12: TypeScript. | — | — |
| T3 | ~~Voicemail~~ Resolved as D15: AMD on. | — | — |
| T4 | Antigravity: confirm stdio MCP support and its tool-call timeout by experiment | D8 `wait_secs` cap | Stage 3 |
| T5 | ~~Urgent flag~~ Resolved as D14: no flag, no default quiet hours. | — | — |
| T6 | The Jarvis-side issue for the JarvisBackend (`agent` origin, brief, escalation) | Stage 4 only | When stage 3 ships |
| T7 | ~~Name~~ Resolved as D13: `callme-agent`. | — | — |
| T8 | Funnel: keep a static route (always reachable, signature-checked) or open it per call (smaller exposure, about 1–2 s more setup)? | D5, `setup` | Stage 1 |
| T9 | Under Codex `workspace-write` (network off) and Claude Code's sandbox, can the CLI `connect()` to the daemon's Unix socket? If not, those modes use the MCP adapter. | D16 default per client | Stage 3 experiment |

## 9. Build order (each stage has a testable exit)

0. **Repo plus baseline.** New repo with the github-ci-security baseline applied (gitleaks
   required, main protected), `config.example.toml`, and a test runner. Exit: a gitleaks-green PR is
   merged.
1. **Daemon plus briefed call (no escalation yet).** Shim ↔ daemon socket, D6 config, D7 limits,
   Twilio dial with signed callbacks, `call_owner`, `await_call`, `get_result`, `end_call`,
   startup cleanup, and the `VoiceLayer` interface with its shared contract tests.
   - 1a `relay` layer. Exit: offline tests with a fake Twilio and a fake LLM cover the limits, the
     signature rejection, idempotent `request_id`, a daemon restart mid-call, and `timeLimit` being
     set. Then one real call from Claude Code on the Mac through Tailscale Funnel returns a
     structured result.
   - 1b `realtime` layer. Exit: the same contract suite passes with a fake Realtime socket, then one
     real call with `voice = "realtime"`.
2. **Async escalation (D1).** `question` events, `reply`, the voice layer filling time while it
   waits, and the 60 s liveness rule. Exit: a scripted test where the agent replies after 20 s and
   another where it never replies, and the call survives both. Plus one live call.
3. **All three clients, CLI plus skill by default, MCP adapter optional.** Install docs and snippets for Claude Code (`claude mcp add callme-agent --
   callme-agent mcp`), Codex (`~/.codex/config.toml` `[mcp_servers.callme-agent]`) and Antigravity
   (`mcp_config.json`), plus a short agent guide on *when* to call. Exit: each client completes a
   live call.
4. **JarvisBackend (optional).** After T6 lands in Jarvis. Exit: the same three-client test, with
   `backend = "jarvis"`.
