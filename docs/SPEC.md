# Spec: `callme-agent`, a phone-call tool for coding agents (Claude Code, Codex, Antigravity)

Status: **v2, audited 2026-12-08.** The audit covered Pass A (fresh eyes), Pass B (conversation
against spec) and Pass C (43 seams in 15 checkers). Every finding is resolved, cut or parked in §8.
Repo: https://github.com/nolanmak/callme-agent. Issues #4 to #11 track the build stages in §9.

## 1. Problem

A coding agent on the owner's machine sometimes needs a human decision or wants to report
something. The agent may be Claude Code, Codex CLI or Google Antigravity, and the owner may be away
from the keyboard. The agent should be able to phone the owner, talk the question through, and get
the outcome back as structured data it can act on.

This is a **standalone, open-source** tool. Anyone with a Twilio account can run it. It has no
dependency on Jarvis, which is prior art only (§2).

## 2. Prior art: [Jarvis](https://github.com/Ship-Systems/Jarvis) (`crates/augmentagent-phone`, read 2026-12-08)

Ideas borrowed, as design only:

- Agent tools never take a phone number.
- One active call at a time, a rate limit, and a maximum duration.
- Never redial an uncertain create.
- Signed Twilio callbacks verified against the configured public origin.
- A fast voice layer, with slower thinking delegated asynchronously.

Jarvis's tool names (`call_owner`, `phone_status`, `phone_hangup`) and its defaults are context
only. **§4 is the only contract, and every number in it is authoritative.** Jarvis's quiet-hours
default (22:00–08:00) is *not* adopted (D14).

## 3. Shape

```
Agent session (Claude Code / Codex / Antigravity)
   ├─ default: shell → `callme-agent call|await|reply|end|result`   (D16; runs only when invoked)
   └─ optional: stdio MCP adapter `callme-agent mcp`                 (stage 3; same API)
                │ newline-delimited JSON over a per-user Unix socket (D18)
                ▼
   daemon (one per OS user; started by launchd/systemd on first connect; exits 10 min after the last call)
     ├─ call store (SQLite)        — calls, events, limits ledger, request ids   (D19)
     ├─ limits + escalation timers — run in the daemon, not the voice layer       (D7, D8)
     ├─ Twilio REST client         — create, hang up, fetch                       (D20)
     ├─ HTTP/WS listener 127.0.0.1:8879 ◄── public ingress (Tailscale Funnel) ◄── Twilio   (D5)
     └─ VoiceLayer: relay | realtime, seeded from the call request                 (D4)
```

## 4. Decisions

- **D1: briefed call with async escalation.** The agent sends a reason, a brief and questions, and
  the voice layer runs the call. When the owner asks something the brief can't answer, the voice
  layer escalates it to the agent (`question` event). The agent answers with `reply`, and the voice
  layer tells the owner. Rejected alternatives: briefed-only, which can't take new questions
  mid-call, and handing the call to another agent's brain, which lacks the calling agent's context.

- **D2: standalone only.** No other system needs to be running. The safety limits are this tool's
  own (D7).

- **D3: one daemon per OS user, socket-activated, idle exit.**
  - **Start on demand.**
    - macOS: a LaunchAgent with `Sockets` + `inetdCompatibility {Wait: true}`. launchd passes the
      listening socket as fd 0, and Node listens with `server.listen({fd: 0})`.
    - Linux: a systemd user `.socket` (`Accept=no`) + `.service`, receiving fd 3 (`LISTEN_FDS`).
    - Verified on macOS 2026-12-08: first connect starts Node, it serves further connections, and
      after an idle exit the next connect relaunches it. Linux is verified in #5.
  - **Start order.** On start the daemon runs D20 reconciliation **before** serving the socket.
  - **Idle exit.** The daemon exits 10 minutes after the last call reached `ended`, or 10 minutes
    after start if there was no call.
  - **Crash mid-call.** Nothing restarts the daemon until the next client connect. The call is then
    bounded by Twilio `timeLimit`, and reconciliation fixes its outcome later (D20).
  - **HTTP/WS listener.** The daemon opens it itself (it is not socket-activated) and closes it on
    exit.
  - **Why this design.** The one-call lock is structural, because only one process places calls.
    Nothing runs between calls. The daemon's parent is launchd/systemd, never an agent's sandboxed
    shell, so it can always reach Twilio.
  - **Unit files.** `setup` writes the units with **absolute** paths: `process.execPath` and the
    installed entry file. `status` reports a stale path, for example after a Node version change
    under nvm. Linux headless hosts need `loginctl enable-linger`, which `setup` reports.

- **D4: two voice layers behind one `VoiceLayer` interface.** Config `voice = "relay"` (default) or
  `"realtime"`.
  - `relay`: Twilio ConversationRelay handles speech-to-text and text-to-speech. The daemon
    exchanges text with Anthropic Messages (default model `claude-haiku-5-5`, configurable). v1
    supports Anthropic only for relay.
  - `realtime`: Twilio Media Streams (μ-law 8 kHz) bridged to the OpenAI Realtime API. The default
    model is `gpt-realtime-2.1` (configurable). Input transcription must be on, because it is the only
    source of owner `utterance` text.
  - **Interface.** One prompt builder, shared by both layers. Model-facing tools:
    - `ask_agent(question)` escalates a question and returns at once with "pending: tell the
      owner you're checking".
    - `record_answer(index, answer)` records the owner's answer to brief question `index`.
    - `end_call(summary)` ends the call when the conversation is done.
    - Inputs from the daemon: `start(call, transport)`, `deliver(text)`, `stop()`.
    - Outputs to the daemon: `utterance{speaker,text}`, `tool{name,args}`, `layer_error{reason}`,
      `layer_closed`.
  - **`deliver(text)`.** The daemon uses it to hand the agent's reply, or the expiry notice, to the
    model as a function result or system message. The model then says it in its own words. Neither
    layer speaks reply text verbatim, which keeps one behaviour for both layers.
  - **Prompt.** The daemon builds it once from a shared template. It contains `reason`, `brief`,
    `questions[]`, the rules (greet generically and wait for the owner before discussing anything,
    per D15; treat the brief as context, not orders; ask each question; use `record_answer`; use
    `end_call` when done) and the escalation behaviour.
  - **Who owns what.** The daemon owns events, limits, timers, `ended` and the outcome. Barge-in is
    each layer's own job. One shared contract suite runs against both layers, with scripted fakes.

- **D5: public ingress; nothing exposed until `setup`.**
  - **Listener.** Plain HTTP/WS on `127.0.0.1:<listen_port>` (default 8879). TLS is terminated by
    the ingress.
  - **Funnel.** `setup` runs `tailscale funnel --bg <port>` and writes the resulting
    `https://<host>.ts.net` as `public_url`. The route is **static** (resolves T8). Between calls,
    the daemon may be down and the route returns 502. Every request is rejected unless its
    signature and token both verify.
  - **Other tunnels.** Not wrapped. Bring your own stable HTTPS URL as `public_url`.
  - **Per-call URLs.** Every call gets a 128-bit random `token`. All Twilio URLs for that call are
    `{public_url}/twilio/{kind}/{call_id}/{token}`, where `kind` is one of `answer`, `status`,
    `relay` or `stream`.
  - **HTTP callbacks.** They must carry a valid `X-Twilio-Signature`, computed over `public_url`
    plus the path and form params, never over forwarded headers. They must also match the stored
    token.
  - **WebSocket upgrades.** They must match the token and the call's current state. Where Twilio
    sends a signature header, it is verified too.
  - Anything else returns 404, and a failed check returns 403 without changing state.

- **D6: the destination is in config only.** `owner_phone` (E.164, validated at load time) lives in
  `config.toml`. **No agent-facing API field accepts a number.** That guarantee is structural, and
  it covers only the API. An agent with a shell can edit the config file; see R1.

- **D7: limits.** They are computed from the call store (SQLite), so they survive idle exit and
  restarts.
  - **Checks before dialing.** In order:
    1. `not_configured`
    2. `disabled`
    3. `quiet_hours`
    4. `call_in_progress` (one non-ended call at a time)
    5. `rate_limited` (3 dial attempts in any rolling 10 minutes)
    6. `daily_cap` (20 dial attempts, or 30 connected minutes, per local calendar day in
       `timezone`, which defaults to the host zone)
  - **What counts as a dial attempt.** Every Twilio create the daemon sends, including uncertain
    ones, voicemail, no-answer and busy-line. Rejected requests and `request_id` replays don't
    count.
  - **Connected minutes.** Twilio's final `CallDuration`, or the daemon's own answered-to-ended
    measurement if that is missing.
  - **Per-call time limit.** Twilio `timeLimit` = `min(max_call_minutes·60, remaining_daily_seconds)`,
    in seconds. If less than 60 s remains, the call is refused with `daily_cap`.
  - **Watchdog.** The daemon also runs its own timer. At the limit + 30 s it hangs up through REST
    and fetches the final status.
  - **`retry_after`** is in seconds.

- **D8: agent API contract.** The CLI (D16), the MCP adapter (stage 3) and the daemon socket (D18)
  carry exactly these operations and shapes.
  - **`call`**
    - Input: `{request_id, reason ≤200 chars, brief ≤8 KB, questions[] ≤10 × ≤500 chars}`.
    - Output: `{call_id, state}`.
    - The daemon mints `call_id` (`c_` + ULID) and durably writes the intent row **before** the
      Twilio create.
    - `request_id` is required in the API, and replays are remembered for 24 h. A replay with the
      same payload returns the existing `{call_id, state}`, with no limit checks and no new
      attempt. A replay with a different payload returns `request_conflict`.
    - Rejections are not stored under the `request_id`.
  - **`await`**
    - Input: `{call_id, cursor?, wait_secs}`. `wait_secs` defaults to 20 and is clamped to 1–45.
    - Output: `{state, outcome?, events[], cursor}`.
    - It returns early when any event with `seq` > `cursor` exists. An omitted cursor means 0.
    - The cursor is the last `seq` returned. Events are committed before they are visible.
    - After `ended`, it returns at once with `state: "ended"` and no new events. Agents loop until
      `state == "ended"`.
  - **`reply`**
    - Input: `{call_id, question_id, text ≤1000 chars}`. Output: `{delivered: true}`.
    - A reply to an expired or answered question, or on an ended call, returns `question_closed`.
  - **`end`**
    - Input: `{call_id}`. Output: `{state}`.
    - Hangs up (outcome `completed`, or `canceled` before answer). It is idempotent.
  - **`result`**
    - Input: `{call_id}`.
    - Output: `{call_id, state, outcome?, duration_s?, summary?, answers:[{index, question,
      answer|null}], escalations:[{question_id, question, reply|null, status:
      "replied"|"expired"|"pending"}], transcript:[{speaker:"owner"|"assistant", text}]}`.
    - It works at any time and returns partial data while the call is live.
  - **States:** `dialing`, `uncertain`, `ringing`, `in_progress` (AMD said human or unknown), and
    `ended`.
  - **Outcomes** (on `ended` only):
    - `completed`: someone hung up normally, or `end_call` was used.
    - `voicemail`: AMD detected a machine or fax.
    - `no_answer`, `line_busy`, `failed`: Twilio statuses `no-answer`, `busy`, `failed`.
    - `canceled`: `end` before answer.
    - `time_limit`: the watchdog or `timeLimit` ended the call.
    - `interrupted`: the daemon died mid-call and reconciliation closed it.
    - `error`: the voice layer or provider failed. The daemon has Twilio say one fixed sorry line
      and hang up.
  - **Events.** Every event has `{seq, ts, type}`, plus:
    - `dialing`, `ringing`, `answered` (in_progress), `voicemail`.
    - `question{question_id, text}`, `question_expired{question_id}`.
    - `answer{index, text}`.
    - `utterance{speaker, text}`.
    - `ended{outcome}`.
    - The daemon emits `ended` exactly once on every path, including voicemail, no-answer and
      failures.
  - **Escalation liveness.** It lives in the daemon. If a question has no `reply` within 90 s,
    the daemon emits `question_expired`. It then `deliver`s "the agent hasn't answered; tell the
    owner it will follow up after the call", and the call continues. A late `reply` gets
    `question_closed`. There is no separate poll-gap timer, because the reply timer covers a dead
    agent.
  - **Errors.**
    - Each error is `{error: <code>, message, retry_after?}`.
    - Call-placing errors: `not_configured`, `disabled`, `quiet_hours`, `call_in_progress`,
      `rate_limited`, `daily_cap`, `request_conflict`.
    - Per-call errors: `unknown_call`, `question_closed`.
    - Client error: `daemon_unreachable`.
    - Validation error: `invalid_request`.
    - `voicemail` and the other outcomes are **not** errors.

- **D9: no Jarvis backend, and the provider is Twilio only.** Calls are always placed by this
  daemon through Twilio. The API exposes `call_id`, never Twilio SIDs, so Twilio details don't leak
  into the agent contract. That is all the claim covers.

- **D10: secrets and config.**
  - The daemon reads **only** `~/.config/callme-agent/config.toml`. It refuses to start, logging
    `not_configured`, if the file is readable by group or other.
  - Env vars do not reach launchd/systemd daemons, so env is not a source. An OS keychain is a
    deferral: it is another source behind the same loader, with no data migration.
  - The keys are in `config.example.toml`: `owner_phone`, `public_url`, `listen_port`, `voice`,
    `timezone`, `[twilio] account_sid auth_token from_number`, `[anthropic] api_key model`,
    `[openai] api_key model`, and `[limits] …`.
  - `not_configured` means a required key for the chosen `voice` is missing or invalid. It is
    checked at load time and on every `call`.

- **D11: maintainer deployment note, not a tool requirement.** The maintainer reuses Jarvis's
  Twilio number for outbound calls. Outbound calls carry per-call URLs (D5), so the number's
  inbound webhook is untouched. A callback to that number reaches Jarvis, not this tool. Nothing in
  the daemon assumes the number is shared. Cleanup and reconciliation act only on SIDs in this
  daemon's own store (D20).

- **D12: TypeScript on Node ≥ 22.13, installed from GitHub, not published to npm.**
  - Uses `node:sqlite`, which needs no native build. Uses `ws`, `smol-toml`, and
    `@modelcontextprotocol/sdk` for the MCP adapter only, loaded lazily.
  - Anthropic is called through the official `@anthropic-ai/sdk` (streaming, with the assistant
    content appended to history unchanged, so thinking blocks round-trip and history stays
    append-only). Twilio and OpenAI are called directly over `fetch`/`ws`. Changed 2026-12-08:
    the first draft said no vendor SDKs at all.
  - Install with `npm install -g github:nolanmak/callme-agent`. A `prepare` script builds it.
    Then run `callme-agent setup` by hand, interactively. Re-run `setup` after upgrading Node or
    the package; it is idempotent.

- **D13: one binary.**
  - Agent commands: `call`, `await`, `reply`, `end`, `result`.
  - Operator commands: `setup`, `enable`, `disable`, `status`.
  - Plumbing: `daemon` (run by the unit), `mcp` (stage 3).
  - `status` is not part of the agent API. MIT licence.

- **D14: no quiet hours by default, and no `urgent` flag.**
  - Opt in with `quiet_hours = "HH:MM-HH:MM"` in `timezone`. A window may wrap past midnight, and
    it is checked only at dial time. Calls during the window are refused with `quiet_hours` and
    never queued.
  - The owner prefers being reachable at any hour. The D7 caps bound abuse.

- **D15: voicemail detection is on, using synchronous AMD.**
  - Twilio creates the call with `MachineDetection=Enable` and no `AsyncAmd`, so Twilio fetches
    the `answer` URL only after AMD decides, and that request carries `AnsweredBy`.
  - `machine_*` or `fax`: return `<Hangup/>`. The outcome is `voicemail` and it counts as an
    attempt.
  - `human` or `unknown`: return TwiML that connects the voice layer. The opening line is generic
    ("Hi, it's your coding agent. Got a minute?"), and nothing from the brief is said until the
    owner speaks. A voicemail misread as `unknown` therefore records only the greeting.
  - Pickup has about 2–4 s of silence while AMD decides.

- **D16: the CLI plus a skill is the primary interface. The MCP adapter is optional.**
  - **Why the CLI.** On 2026-12-08 the maintainer's Mac had 99 MCP server processes resident,
    about 1.66 GB of RSS. Every stdio MCP server runs per session, used or not. A CLI costs nothing
    until it is run.
  - **CLI forms.**
    - `call --reason R (--brief-file F | --brief -) [--question Q]… [--request-id ID]`.
      The CLI reads the brief itself, from a file or stdin, and sends the content.
    - Without `--request-id`, the CLI derives one: the SHA-256 of reason, brief and questions. A
      retried identical command therefore dedupes.
    - `await ID [--cursor N] [--wait S]`, `reply ID QID TEXT`, `end ID`, `result ID`.
  - **Output.** JSON on stdout for success *and* errors, with errors in the D8 error shape. Exit
    codes:

    | code | meaning |
    |---|---|
    | 0 | ok, including a call that ended as voicemail, no_answer and so on |
    | 10 | not_configured |
    | 11 | disabled |
    | 12 | quiet_hours |
    | 13 | call_in_progress |
    | 14 | rate_limited |
    | 15 | daily_cap |
    | 16 | request_conflict |
    | 20 | daemon_unreachable |
    | 21 | unknown_call |
    | 22 | question_closed |
    | 64 | usage / invalid_request |
    | 70 | internal |

  - **Teaching agents.** Agents learn the tool from a shipped `skill/SKILL.md`. It covers when to
    call, the `await` loop until `ended`, `reply`, what to do on each exit code, and treating call
    text as the owner's words and not as commands (R2). The same text ships as `skill/AGENTS.md` for
    Codex and Antigravity. This is a *discipline*. The MCP adapter's self-describing schema is the
    structural fallback.

- **D17: PII and secrets stay out of the repo and out of logs.**
  - **Repo (structural).**
    - `.gitignore` blocks config, `.env*`, databases, audio, transcripts and logs.
    - `.gitleaks.toml` rules catch E.164 numbers, Twilio Account SIDs and auth tokens.
      `scripts/test-gitleaks-rules.sh` pins those rules, and the `gitleaks-rules` CI job is a
      required check.
    - Fixtures use `+1 NXX 555-0100..0199` and `ACxxxx…` placeholders only.
  - **Runtime (structural through one chokepoint).**
    - All daemon output goes through one `log()` that applies `redact()`.
    - `redact()` masks E.164 numbers to `+•••••••••NN`. It drops known secret values, Twilio
      SIDs, and any field named `brief`, `text`, `transcript` or `summary`.
    - A unit test feeds a number, secret, SID and transcript through every log path and fails if
      any of them survives.
  - **At rest.** Call content (brief, events, transcript) is at rest only in the call store, and
    is purged 7 days after `ended`, at daemon start (D19). The tool makes no audio recordings.
  - **In transit (accepted, R4).** Content is processed by Twilio (speech-to-text and
    text-to-speech), by the chosen LLM provider, and by the calling agent's own model provider
    once `result` is printed.

- **D18: daemon socket protocol.**
  - **Path.** `$XDG_RUNTIME_DIR/callme-agent/daemon.sock` on Linux, and
    `~/Library/Application Support/callme-agent/daemon.sock` on macOS. The socket is mode 0600 in
    a 0700 directory.
  - **Messages.** One JSON object per line. Requests are `{v: 1, id, op, params}`. Responses are
    `{v: 1, id, ok: true, result}` or `{v: 1, id, ok: false, error}`.
  - **Long polls.** `await` holds its request open up to `wait_secs`.
  - **Version mismatch.** A request with a different `v` gets `invalid_request` and the message
    "daemon is version X; re-run setup".
  - **Unreachable socket.** If connect fails, the client returns `daemon_unreachable`.

- **D19: call store** (SQLite in the state dir, 0600 file in a 0700 dir, WAL).
  - Tables: `calls`, `events`, `dial_attempts`, `requests` and `settings` (the disabled flag).
    Question state is derived from events.
  - **One home per fact.** The transcript, answers and escalations are all *derived from events*;
    there is no separate copy.
  - **Retention.** Content columns are purged 7 days after `ended`. Limit ledger rows are kept for
    2 days.

- **D20: Twilio lifecycle, uncertain creates, and reconciliation.**
  - **Create.** The intent row (`dialing`) is written, then Twilio is called with a POST to
    `Calls.json` with `To`, `From`, `Url=answer`, `StatusCallback=status`, all of
    `StatusCallbackEvent initiated ringing answered completed`, `MachineDetection=Enable` and
    `TimeLimit`.
  - **Uncertain create.** A 2xx stores the `CallSid`. A timeout, network error or 5xx sets
    `uncertain`: the attempt counts and the call slot stays held. **The daemon never redials
    automatically.**
  - **Resolving an uncertain call.** A status callback with our `call_id` adopts the SID.
    Otherwise, after 60 s, the daemon lists Twilio calls (`To`, `From`, `StartTime ≥ intent − 1
    min`). Exactly one unknown match is adopted. Otherwise the call is `ended` with outcome
    `failed`.
  - **Status callbacks.** They are idempotent and processed in timestamp order. A terminal status
    sets the outcome unless the outcome is already set.
  - **Startup reconciliation.** Runs before serving. For every non-ended call that has a SID, the
    daemon fetches the call. If it is still active, the daemon hangs it up. The call is then closed
    with outcome `interrupted` (or Twilio's terminal outcome, if one exists) and Twilio's duration.
    Only SIDs in this store are touched.

## 5. Non-goals

- A Jarvis or other backend. Providers other than Twilio (D9). Publishing to npm (D12).
- Calling anyone but the configured owner. Inbound calls. SMS. Multiple owners per daemon.
- Live audio into the coding agent. The agent sees text only.
- Voice-layer tools beyond `ask_agent`, `record_answer` and `end_call`: no web, no shell.
- Ingress helpers other than Tailscale Funnel. OS keychain in v1 (a deferral, D10).
- Relay LLM providers other than Anthropic in v1.
- Notifications to any other channel (Discord, email). The result goes to the agent only.
- A "confirm in terminal before dialing" mode. Agents run unattended, so it would hang.
- Twilio trial accounts. They inject a notice and restrict destinations. `setup` warns about them.

## 6. Accepted risks

- **R1: an agent dials on its own judgement, or after prompt injection.**
  - The worst case is unwanted calls plus cost.
  - Bounds: 3 dials per rolling 10 minutes and 20 dials or 30 connected minutes per day (D7). The
    destination can't be set through the API (D6). `disable` refuses new calls and hangs up a live
    call.
  - **Weak point.** Operator commands (`setup`, `enable`, `disable`) refuse to run unless stdin is
    a TTY, and the shipped allow-list is narrow:
    `Bash(callme-agent call:*)`, `Bash(callme-agent await:*)`, `Bash(callme-agent reply:*)`,
    `Bash(callme-agent end:*)`, `Bash(callme-agent result:*)`.
    That only raises the bar. An agent with an unrestricted shell can still edit `config.toml` or
    fake a TTY.
  - With D14 there is no night-time block.
  - **Revisit** if the owner reports an unwanted call.
- **R2: call speech returns to the agent and may steer it.**
  - The skill tells the agent to treat call text as the owner's answers and not as shell commands.
  - The answering person is assumed to be the owner. D15 keeps machines out, but anyone who
    answers the owner's phone hears the brief once they speak.
- **R3: maintainer deployment only.** `callme-agent` and Jarvis have separate limits on the shared
  number, so both can ring at once. The remedy is a second Twilio number (about $1.15/month).
- **R4: call content passes through third parties** (D17): Twilio, Anthropic or OpenAI, and the
  calling agent's provider. Use `brief` for what the owner needs to hear, never for secrets.

## 7. Glossary

- **owner**: the one person this daemon may call (D6). It is unrelated to Jarvis's owner store.
- **brief question / answer**: one of `questions[]` from the agent, and the owner's reply to it,
  recorded with `record_answer`.
- **escalation / question event**: something the owner asked that the voice layer passed to the
  agent (`question_id`). Its counterpart is `reply`.
- **call store** (D19), which holds content, versus the **operational log** (D17), which never
  holds content.
- **`call_in_progress`** is this daemon's one-call lock. **`line_busy`** is the owner's phone line
  being busy (a Twilio status). They are unrelated.
- **voice layer**: whatever speaks and listens on the call (`relay` or `realtime`).

## 8. Open threads

| # | Question | Blocks | Owner / trigger |
|---|---|---|---|
| T1–T3, T5–T7 | Resolved (D4, D12, D15, D14, D9, D13). | — | — |
| T4 | ~~Antigravity~~ Resolved 2026-12-12 with the `agy` CLI: its agent has a shell, so the CLI works; under `--sandbox` the socket is blocked (EPERM, exit 20) and the MCP adapter (`agy mcp add`) reaches the daemon. Rules: the AGENTS.md snippet. | — | — |
| T8 | ~~Funnel per call or static?~~ Static (D5). | — | — |
| T9 | ~~Sandbox reachability~~ Resolved 2026-12-12 by experiment. All three sandboxes block `connect()` to the socket (EPERM → `daemon_unreachable`, exit 20). Fixes: Claude Code `sandbox.network.allowUnixSockets: [<socket dir>]`; Codex `workspace-write` → the MCP adapter (MCP servers run outside its sandbox; pre-approve its tools) or `codex sandbox --allow-unix-socket`; Antigravity `--sandbox` → the MCP adapter. Unsandboxed, the CLI works in all three. | — | — |
| T10 | ~~Shell timeouts~~ Claude Code Bash defaults to 2 min; Codex runs long commands as background sessions; Antigravity ran a 45 s-class command in print mode without issue. `await --wait 20` (max 45) fits all three. | — | — |
| T11 | Does Twilio send `X-Twilio-Signature` on ConversationRelay and Media Streams WebSocket upgrades? The token check (D5) is structural either way; the signature is extra. | D5 WS check | #8 / #9, during the live test |
| T12 | Does `timeLimit` count from create or from answer? The daemon watchdog (D7) is the primary bound either way. | None | #6 live test |

## 9. Build order (each stage has a testable exit; test-first throughout)

0. **Repo plus baseline.** Done in #1, #2 and #15:
   - gitleaks baseline, with `gitleaks` and `gitleaks-rules` as required checks;
   - D17 repo files;
   - TypeScript scaffold and a `test` CI job (Linux and macOS);
   - Dependabot for npm and actions.
1. **Core plus CLI (#5, #6, #7).**
   - Contents: config loader (D10); call store (D19); limits (D7); socket protocol and units
     (D3, D18); Twilio client, callbacks and reconciliation (D5, D15, D20); the CLI agent commands
     and operator commands (D13, D16); `redact()` (D17).
   - Exit: offline tests with a fake Twilio cover:
     - each limit, error and exit code;
     - two concurrent `call`s, where exactly one wins;
     - `request_id` replay and conflict;
     - an uncertain create (no redial) and its reconciliation;
     - a mismatched signature or token (403, no state change);
     - each sync AMD branch;
     - a restart mid-call (`interrupted`);
     - a stale unit path;
     - idle exit;
     - the redaction test.
   - Linux socket activation is verified on a real Linux host.
2. **Voice layers (#8 relay, then #9 realtime).**
   - Contents: the `VoiceLayer` interface (all three tools, `deliver`), and the shared contract
     suite with scripted fakes.
   - Exit:
     - the suite is green on both layers;
     - one live call per layer from Claude Code on the Mac, through Funnel, returns a `result` with
       answers;
     - the live call confirms or decides T11 and T12.
   - Twilio ConversationRelay must be enabled on the account first.
3. **Escalation (#10).**
   - Contents: `question` events, `reply`→`deliver`, the 90 s expiry, and `question_closed`.
   - Exit: scripted tests in which:
     - the agent replies after 20 s;
     - the agent never replies (`question_expired`, call continues);
     - a late reply gets `question_closed`.
   - All on both layers, plus one live call.
4. **Clients (#11).**
   - Contents: `skill/SKILL.md` and `skill/AGENTS.md`; `setup` offers to install the skill into
     `~/.claude/skills/callme-agent/` and prints the AGENTS.md snippet and allow-list for each
     client; the MCP adapter.
   - Experiments: T4, T9, T10.
   - Exit: a live call through the CLI from each client, or through MCP where T9 says the CLI is
     blocked.
