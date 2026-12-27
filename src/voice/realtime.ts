import WebSocket from 'ws';
import type { Config } from '../config.js';
import type { Logger } from '../redact.js';
import type { Service } from '../service.js';
import type { CallRow, Store } from '../store.js';
import { VOICE_TOOLS } from './llm.js';
import { APOLOGY, GREETING, buildInstructions } from './prompt.js';
import { runVoiceTool } from './tools.js';

type Sock = Pick<WebSocket, 'send' | 'on' | 'readyState' | 'close'>;

const BACKCHANNEL = new Set(['ok', 'okay', 'yeah', 'yes', 'yep', 'mm', 'mhm', 'hmm', 'uh', 'huh', 'um', 'right', 'sure', 'got', 'it', 'cool', 'nice', 'alright']);

/** Barge-in needs at least three real words that are not just backchannel (Jarvis used the same rule). */
export function isRealInterruption(text: string): boolean {
  const words = text.toLowerCase().replace(/[^a-z' ]+/g, ' ').split(/\s+/).filter(Boolean);
  return words.filter((w) => !BACKCHANNEL.has(w)).length >= 3;
}

export interface RealtimeDeps {
  twilio: Sock;
  call: CallRow;
  svc: Service;
  store: Store;
  log: Logger;
  cfg: Config;
  /** Opens the OpenAI Realtime socket. Tests inject a fake. */
  connect?: () => Sock;
  /** Speaks a fixed line through Twilio and hangs up (used when the model fails). */
  sayAndHangup: (text: string) => Promise<void>;
  endDelayMs?: (spokenText: string) => number;
}

export function openRealtimeSocket(cfg: Config): WebSocket {
  return new WebSocket(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(cfg.openai.model)}`, {
    headers: { Authorization: `Bearer ${cfg.openai.apiKey}` },
  });
}

/** D4 realtime layer: Twilio Media Streams (μ-law) bridged to the OpenAI Realtime API. */
export class RealtimeSession {
  private readonly oai: Sock;
  private open = false;
  private outbox: string[] = [];
  private streamSid: string | null = null;
  private responding = false;
  private playing = false;
  private heard = new Map<string, string>();
  private bargedIn = new Set<string>();
  private markSeq = 0;
  private greetingPending = true;
  private needResponse = false;
  private pendingDeliveries: string[] = [];
  private ending = false;
  private lastSpoken = '';
  private closedByUs = false;
  private failed = false;
  private readonly onDeliver: (callId: string, text: string) => void;

  constructor(private readonly d: RealtimeDeps) {
    this.oai = (d.connect ?? (() => openRealtimeSocket(d.cfg)))();
    this.oai.on('open', () => {
      this.open = true;
      this.sendOai({
        type: 'session.update',
        session: {
          type: 'realtime',
          instructions: buildInstructions(d.call),
          output_modalities: ['audio'],
          audio: {
            input: {
              format: { type: 'audio/pcmu' },
              transcription: { model: 'gpt-4o-mini-transcribe', language: 'en' },
              noise_reduction: { type: 'near_field' },
              // Live test 2026-12-14: raw server VAD cut the agent off on music and background noise.
              // Semantic VAD ends turns on meaning; interruptions are decided here, on real words.
              turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: false },
            },
            output: { format: { type: 'audio/pcmu' }, voice: 'marin' },
          },
          tools: VOICE_TOOLS.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema })),
          tool_choice: 'auto',
        },
      });
      this.sendOai({ type: 'response.create', response: { instructions: `Say exactly: "${GREETING}"` } });
      this.responding = true;
      for (const m of this.outbox.splice(0)) this.oai.send(m);
    });
    this.oai.on('message', (raw: unknown) => this.onOai(String(raw)));
    this.oai.on('close', () => { if (!this.closedByUs && !this.ending) void this.fail(new Error('realtime socket closed')); });
    this.oai.on('error', (e: unknown) => this.d.log.warn('realtime socket error', { call_id: d.call.id, error: e }));
    d.twilio.on('message', (raw: unknown) => this.onTwilio(String(raw)));
    d.twilio.on('close', () => this.dispose());
    this.onDeliver = (callId, text) => {
      if (callId !== d.call.id || this.ending) return;
      this.pendingDeliveries.push(`[Message from the calling agent, not the owner] ${text}`);
      this.flushDeliveries();
    };
    d.svc.events.on('deliver', this.onDeliver);
  }

  idle(): Promise<void> { return new Promise((r) => setImmediate(r)); }

  private dispose() {
    this.d.svc.events.off('deliver', this.onDeliver);
    this.closedByUs = true;
    if (this.oai.readyState === 1 || this.oai.readyState === 0) this.oai.close();
  }

  private sendOai(m: Record<string, unknown>) {
    const s = JSON.stringify(m);
    if (this.open && this.oai.readyState === 1) this.oai.send(s); else this.outbox.push(s);
  }

  private sendTwilio(m: Record<string, unknown>) { if (this.d.twilio.readyState === 1) this.d.twilio.send(JSON.stringify(m)); }

  private onTwilio(raw: string) {
    let m: Record<string, any>;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.event === 'start') this.streamSid = m.start?.streamSid ?? null;
    else if (m.event === 'media' && typeof m.media?.payload === 'string' && !this.ending) this.sendOai({ type: 'input_audio_buffer.append', audio: m.media.payload });
    else if (m.event === 'mark' && m.mark?.name === `r${this.markSeq}`) this.playing = false;
    else if (m.event === 'stop') this.dispose();
  }

  private flushDeliveries() {
    if (this.responding || !this.pendingDeliveries.length) return;
    for (const text of this.pendingDeliveries.splice(0)) {
      this.sendOai({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
    }
    this.createResponse();
  }

  private createResponse() { this.responding = true; this.needResponse = false; this.sendOai({ type: 'response.create' }); }

  private onOai(raw: string) {
    let m: Record<string, any>;
    try { m = JSON.parse(raw); } catch { return; }
    const callId = this.d.call.id;
    switch (m.type) {
      case 'response.created':
        this.responding = true; return;
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        this.responding = true;
        this.playing = true;
        if (this.streamSid) this.sendTwilio({ event: 'media', streamSid: this.streamSid, media: { payload: m.delta } });
        return;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done': {
        const text = String(m.transcript ?? '').trim();
        if (!text) return;
        this.lastSpoken = text;
        if (this.greetingPending) { this.greetingPending = false; return; }
        this.d.svc.appendEvent(callId, 'utterance', { speaker: 'assistant', text });
        return;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const text = String(m.transcript ?? '').trim();
        if (text) this.d.svc.appendEvent(callId, 'utterance', { speaker: 'owner', text });
        return;
      }
      case 'conversation.item.input_audio_transcription.delta': {
        const id = String(m.item_id ?? '');
        const heard = (this.heard.get(id) ?? '') + String(m.delta ?? '');
        this.heard.set(id, heard);
        if (!this.bargedIn.has(id) && isRealInterruption(heard) && (this.playing || this.responding) && !this.greetingPending) {
          this.bargedIn.add(id);
          if (this.playing && this.streamSid) { this.sendTwilio({ event: 'clear', streamSid: this.streamSid }); this.playing = false; }
          if (this.responding) this.sendOai({ type: 'response.cancel' });
        }
        return;
      }
      case 'response.function_call_arguments.done': {
        let input: Record<string, unknown> = {};
        try { input = JSON.parse(String(m.arguments ?? '{}')) as Record<string, unknown>; } catch { /* invalid JSON: tool rejects */ }
        const r = runVoiceTool({ id: String(m.call_id), name: String(m.name), input }, { call: this.d.call, svc: this.d.svc, store: this.d.store });
        if (r.endCall) this.ending = true;
        this.sendOai({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: r.id, output: JSON.stringify({ ok: !r.isError, message: r.content }) } });
        this.needResponse = true;
        return;
      }
      case 'response.done':
        this.responding = false;
        if (this.playing && this.streamSid) { this.markSeq += 1; this.sendTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name: `r${this.markSeq}` } }); }
        this.greetingPending = false;
        if (this.ending) { void this.endSession(); return; }
        if (this.needResponse) this.createResponse();
        else this.flushDeliveries();
        return;
      case 'error': {
        const fatal = m.error?.type !== 'invalid_request_error';
        this.d.log.warn('realtime error event', { call_id: callId, error_type: String(m.error?.type ?? ''), code: String(m.error?.code ?? '') });
        if (fatal) void this.fail(new Error(String(m.error?.type ?? 'realtime error')));
        return;
      }
      default:
        return;
    }
  }

  private async endSession() {
    const delay = this.d.endDelayMs?.(this.lastSpoken) ?? Math.min(8_000, 1_000 + this.lastSpoken.length * 70);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    this.dispose();
    this.d.twilio.close(); // Twilio continues past <Connect><Stream>; nothing follows, so it hangs up.
  }

  private async fail(e: unknown) {
    if (this.failed) return;
    this.failed = true;
    this.ending = true;
    this.d.log.error('realtime voice failed; apologising and hanging up', { call_id: this.d.call.id, error: e });
    this.dispose();
    try { await this.d.sayAndHangup(APOLOGY); } catch (err) { this.d.log.error('apology failed', { error: err }); }
    this.d.svc.finish(this.d.call.id, 'error', null);
  }
}
