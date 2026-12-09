import type WebSocket from 'ws';
import type { Logger } from '../redact.js';
import type { Service } from '../service.js';
import type { CallRow, Store } from '../store.js';
import type { ChatLlm, LlmHistory, LlmToolUse } from './llm.js';
import { APOLOGY, GREETING, buildInstructions } from './prompt.js';
import { runVoiceTool } from './tools.js';

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const MAX_TOOL_ROUNDS = 5;

/** D4/D15: TwiML that connects ConversationRelay after AMD said human. */
export function relayTwiml(call: CallRow, publicUrl: string): string {
  const wss = publicUrl.replace(/^https:/, 'wss:') + `/twilio/relay/${call.id}/${call.token}`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay url="${attr(wss)}" welcomeGreeting="${attr(GREETING)}" interruptible="any" /></Connect></Response>`;
}

export interface RelayDeps {
  ws: Pick<WebSocket, 'send' | 'on' | 'readyState' | 'close'>;
  call: CallRow;
  svc: Service;
  store: Store;
  llm: ChatLlm;
  log: Logger;
  /** How long to wait before ending, so the goodbye is heard. */
  endDelayMs?: (spokenText: string) => number;
}

/** One ConversationRelay session: owner speech in, streamed model text out (D4). History is append-only. */
export class RelaySession {
  readonly instructions: string;
  private history: LlmHistory = [{ role: 'assistant', content: GREETING }];
  private queue: Promise<void> = Promise.resolve();
  private current: AbortController | null = null;
  private interruptNote: string | null = null;
  private ending = false;
  private readonly onDeliver: (callId: string, text: string) => void;

  constructor(private readonly d: RelayDeps) {
    this.instructions = buildInstructions(d.call);
    // Anthropic requires the first message to be from the user; the greeting is the call's opener.
    this.history = [{ role: 'user', content: '[The call connected. You said the greeting below; now wait for the owner.]' }, { role: 'assistant', content: GREETING }];
    d.ws.on('message', (raw: unknown) => this.onMessage(String(raw)));
    d.ws.on('close', () => this.dispose());
    this.onDeliver = (callId, text) => {
      if (callId !== d.call.id || this.ending) return;
      this.enqueue(async () => {
        this.history.push({ role: 'user', content: `[Message from the calling agent, not the owner] ${text}` });
        await this.runModel();
      });
    };
    d.svc.events.on('deliver', this.onDeliver);
  }

  idle(): Promise<void> { return this.queue.then(() => new Promise((r) => setImmediate(r))).then(() => this.queue); }

  private dispose() { this.current?.abort(); this.d.svc.events.off('deliver', this.onDeliver); }

  private enqueue(fn: () => Promise<void>) {
    this.queue = this.queue.then(fn).catch((e) => this.d.log.error('relay turn failed', { call_id: this.d.call.id, error: e }));
  }

  private send(msg: Record<string, unknown>) { if (this.d.ws.readyState === 1) this.d.ws.send(JSON.stringify(msg)); }

  private onMessage(raw: string) {
    let m: Record<string, unknown>;
    try { m = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    switch (m.type) {
      case 'prompt': {
        if (m.last !== true || typeof m.voicePrompt !== 'string' || !m.voicePrompt.trim() || this.ending) return;
        const text = m.voicePrompt;
        this.enqueue(async () => {
          this.d.svc.appendEvent(this.d.call.id, 'utterance', { speaker: 'owner', text });
          const note = this.interruptNote;
          this.interruptNote = null;
          this.history.push({ role: 'user', content: note ? `${note}\n${text}` : text });
          await this.runModel();
        });
        return;
      }
      case 'interrupt': {
        const heard = typeof m.utteranceUntilInterrupt === 'string' ? m.utteranceUntilInterrupt : '';
        this.interruptNote = `[The owner interrupted you; they only heard: "${heard}"]`;
        this.current?.abort();
        return;
      }
      case 'error':
        this.d.log.warn('conversation relay reported an error', { call_id: this.d.call.id, description: String(m.description ?? '') });
        return;
      default:
        return;
    }
  }

  private async runModel(): Promise<void> {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const ac = new AbortController();
      this.current = ac;
      let streamed = false;
      let turn;
      try {
        turn = await this.d.llm.turn(this.instructions, this.history, {
          signal: ac.signal,
          onText: (t) => { if (!ac.signal.aborted && t) { streamed = true; this.send({ type: 'text', token: t, last: false }); } },
        });
      } catch (e) {
        if (ac.signal.aborted) return; // barge-in: nothing appended, history stays append-only
        await this.fail(e);
        return;
      } finally {
        this.current = null;
      }
      if (ac.signal.aborted) return;
      if (streamed) this.send({ type: 'text', token: '', last: true });
      this.history.push({ role: 'assistant', content: turn.assistantContent as never });
      if (turn.text.trim()) this.d.svc.appendEvent(this.d.call.id, 'utterance', { speaker: 'assistant', text: turn.text.trim() });
      if (!turn.toolUses.length) return;
      const results = turn.toolUses.map((t) => this.runTool(t));
      this.history.push({ role: 'user', content: results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })) });
      if (this.ending) { await this.endSession(turn.text); return; }
    }
  }

  private runTool(t: LlmToolUse) {
    const r = runVoiceTool(t, { call: this.d.call, svc: this.d.svc, store: this.d.store });
    if (r.endCall) this.ending = true;
    return r;
  }

  private async endSession(lastSpoken: string) {
    const delay = this.d.endDelayMs?.(lastSpoken) ?? Math.min(8_000, 1_000 + lastSpoken.length * 70);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    this.send({ type: 'end' });
  }

  private async fail(e: unknown) {
    this.d.log.error('voice model failed; apologising and hanging up', { call_id: this.d.call.id, error: e });
    this.ending = true;
    this.send({ type: 'text', token: APOLOGY, last: true });
    await this.endSession(APOLOGY);
    this.d.svc.finish(this.d.call.id, 'error', null);
  }
}
