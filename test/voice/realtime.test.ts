import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { Store } from '../../src/store.js';
import { loadConfig } from '../../src/config.js';
import { Service } from '../../src/service.js';
import { createLogger } from '../../src/redact.js';
import { CallLifecycle } from '../../src/lifecycle.js';
import { RealtimeSession } from '../../src/voice/realtime.js';
import { FakeTelephony, FakeClock } from '../helpers/fakes.js';
import { tempDir, writeConfig } from '../helpers/tmp.js';
import { voiceLayerContract, type Harness, type ScriptStep } from './contract.js';

class FakeSocket extends EventEmitter {
  sent: Array<Record<string, unknown>> = [];
  readyState = 1;
  send(data: string) { this.sent.push(JSON.parse(data)); this.emit('sent', JSON.parse(data)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); }
  recv(m: Record<string, unknown>) { this.emit('message', JSON.stringify(m)); }
}

/** A scripted stand-in for the OpenAI Realtime server: each response.create plays the next ScriptStep. */
class FakeOpenAI {
  steps: ScriptStep[] = [];
  cancelled = 0;
  n = 0;
  constructor(readonly sock: FakeSocket, readonly spokenLog: string[]) {
    sock.on('sent', (m: Record<string, unknown>) => {
      if (m.type === 'response.cancel') this.cancelled += 1;
      if (m.type === 'response.create') setImmediate(() => this.respond(m));
    });
  }
  respond(m: Record<string, unknown>) {
    const ins = ((m.response as Record<string, unknown> | undefined)?.instructions as string | undefined) ?? '';
    if (ins.startsWith('Say exactly')) { this.audio(ins.slice(13, -1)); this.done(); return; }
    const step = this.steps.shift() ?? {};
    if (step.fail) { this.sock.recv({ type: 'error', error: { type: 'server_error', message: 'boom' } }); this.sock.close(); return; }
    if (step.say) this.audio(step.say);
    for (const t of step.tools ?? []) {
      this.n += 1;
      this.sock.recv({ type: 'response.function_call_arguments.done', call_id: `call_${this.n}`, item_id: `item_${this.n}`, name: t.name, arguments: JSON.stringify(t.input) });
    }
    this.done();
  }
  audio(text: string) {
    this.n += 1;
    const id = `item_${this.n}`;
    this.sock.recv({ type: 'response.output_audio.delta', item_id: id, delta: Buffer.from('fake-ulaw').toString('base64') });
    this.sock.recv({ type: 'response.output_audio_transcript.done', item_id: id, transcript: text });
    this.spokenLog.push(text);
  }
  done() { this.sock.recv({ type: 'response.done', response: { status: 'completed' } }); }
}

async function makeRealtime(): Promise<Harness & { twilio: FakeSocket; openai: FakeOpenAI; tel: FakeTelephony }> {
  const dir = tempDir();
  const cfg = loadConfig(writeConfig(dir, (await import('../helpers/tmp.js')).VALID_TOML.replace('voice = "relay"', 'voice = "realtime"') + '\n[openai]\napi_key = "fake_openai_key"\n'));
  const store = Store.open(join(dir, 'c.db'));
  const clock = new FakeClock();
  const tel = new FakeTelephony();
  const svc = new Service({ store, config: () => cfg, telephony: tel, now: clock.now, log: createLogger(() => {}) });
  const life = new CallLifecycle({ store, svc, telephony: tel, now: clock.now, log: createLogger(() => {}), config: () => cfg, connectVoice: () => '' });
  const { call_id } = await svc.call({ request_id: 'r', reason: 'Deploy v2 to prod', brief: 'We are about to deploy v2. Tests pass.', questions: ['Ship it today?', 'Which region first?'] });
  store.setState(call_id, 'in_progress', { answeredAt: clock.t });
  const call = store.getCall(call_id)!;
  const twilio = new FakeSocket();
  const oai = new FakeSocket();
  const spoken: string[] = [];
  const openai = new FakeOpenAI(oai, spoken);
  let instructions = '';
  oai.on('sent', (m: Record<string, unknown>) => { if (m.type === 'session.update') instructions = String((m.session as Record<string, unknown>).instructions); });
  const session = new RealtimeSession({ twilio: twilio as never, call, svc, store, log: createLogger(() => {}), cfg,
    connect: () => { setImmediate(() => oai.emit('open')); return oai as never; },
    sayAndHangup: async (text) => { spoken.push(text); twilio.close(); }, endDelayMs: () => 0 });
  twilio.recv({ event: 'start', start: { streamSid: 'MZ1', callSid: call.sid } });
  await new Promise((r) => setImmediate(r));
  await session.idle();
  const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); await session.idle(); } };
  const lastUserText = () => {
    const items = oai.sent.filter((m) => m.type === 'conversation.item.create').map((m) => m.item as Record<string, unknown>).filter((i) => i.type === 'message');
    return JSON.stringify(items.at(-1) ?? '');
  };
  return {
    svc, store, call, twilio, openai, tel,
    script: (s) => { openai.steps.push(...s); },
    ownerSays: async (text) => {
      twilio.recv({ event: 'media', streamSid: 'MZ1', media: { payload: Buffer.from('owner-audio').toString('base64') } });
      oai.recv({ type: 'input_audio_buffer.speech_started' });
      oai.recv({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'in_1', transcript: text });
      oai.recv({ type: 'input_audio_buffer.speech_stopped' });
      setImmediate(() => openai.respond({})); // server VAD creates the response
      await settle();
    },
    interrupt: async () => { oai.recv({ type: 'input_audio_buffer.speech_started' }); await settle(); },
    spoken: () => spoken.filter((s) => s !== "Hi, it's your coding agent. Got a minute?"),
    sessionEnded: () => twilio.readyState === 3,
    instructions: () => instructions,
    lastModelInput: lastUserText,
    aborted: () => openai.cancelled > 0,
    settle,
    advance: async (seconds) => { clock.advance(seconds * 1000); await life.tick(); await settle(); },
  };
}

voiceLayerContract('realtime', makeRealtime);

describe('realtime specifics (D4)', () => {
  it('configures μ-law audio both ways, input transcription, server VAD and the three tools', async () => {
    const h = await makeRealtime();
    const upd = (h.openai.sock.sent.find((m) => m.type === 'session.update')!.session) as Record<string, any>;
    expect(upd.type).toBe('realtime');
    expect(upd.audio.input.format.type).toBe('audio/pcmu');
    expect(upd.audio.output.format.type).toBe('audio/pcmu');
    expect(upd.audio.input.transcription.model).toBeTruthy();
    expect(upd.audio.input.turn_detection).toMatchObject({ type: 'semantic_vad', eagerness: 'low', interrupt_response: false, create_response: true });
    expect(upd.audio.input.noise_reduction).toEqual({ type: 'near_field' });
    expect(upd.audio.input.transcription.language).toBe('en');
    expect(upd.tools.map((t: { name: string }) => t.name).sort()).toEqual(['ask_agent', 'end_call', 'record_answer']);
  });

  it('opens with the generic greeting before anything else', async () => {
    const h = await makeRealtime();
    const first = h.openai.sock.sent.find((m) => m.type === 'response.create')!;
    expect(JSON.stringify(first)).toContain("Hi, it's your coding agent. Got a minute?");
    expect(JSON.stringify(first)).not.toContain('Deploy');
  });

  it('forwards model audio to Twilio and caller audio to the model', async () => {
    const h = await makeRealtime();
    h.script([{ say: 'Hello.' }]);
    await h.ownerSays('hi');
    expect(h.twilio.sent.some((m) => m.event === 'media' && m.streamSid === 'MZ1')).toBe(true);
    expect(h.openai.sock.sent.some((m) => m.type === 'input_audio_buffer.append')).toBe(true);
  });

  it('noise does not interrupt: speech_started alone neither clears playback nor cancels (live test 2026-12-14)', async () => {
    const h = await makeRealtime();
    h.openai.sock.recv({ type: 'response.created' });
    h.openai.sock.recv({ type: 'response.output_audio.delta', item_id: 'x', delta: 'AA==' });
    h.openai.sock.recv({ type: 'input_audio_buffer.speech_started' });
    await h.settle();
    expect(h.twilio.sent.some((m) => m.event === 'clear')).toBe(false);
    expect(h.openai.cancelled).toBe(0);
  });

  it('three real words from the owner while the agent talks is a barge-in: clear playback and cancel', async () => {
    const h = await makeRealtime();
    h.openai.sock.recv({ type: 'response.created' });
    h.openai.sock.recv({ type: 'response.output_audio.delta', item_id: 'x', delta: 'AA==' });
    h.openai.sock.recv({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'in_9', delta: 'Wait, ' });
    await h.settle();
    expect(h.openai.cancelled).toBe(0);
    h.openai.sock.recv({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'in_9', delta: 'hold on a second' });
    await h.settle();
    expect(h.twilio.sent.filter((m) => m.event === 'clear')).toHaveLength(1);
    expect(h.openai.cancelled).toBe(1);
  });

  it('backchannels never barge in', async () => {
    const h = await makeRealtime();
    h.openai.sock.recv({ type: 'response.created' });
    h.openai.sock.recv({ type: 'response.output_audio.delta', item_id: 'x', delta: 'AA==' });
    h.openai.sock.recv({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'in_8', delta: 'mm hmm okay yeah' });
    await h.settle();
    expect(h.openai.cancelled).toBe(0);
    expect(h.twilio.sent.some((m) => m.event === 'clear')).toBe(false);
  });

  it('after the agent finishes, words from the owner do not cancel anything (nothing to cancel)', async () => {
    const h = await makeRealtime();
    h.script([{ say: 'Done talking.' }]);
    await h.ownerSays('hello there friend');
    const mark = h.twilio.sent.filter((m) => m.event === 'mark').at(-1)!;
    h.twilio.recv({ event: 'mark', streamSid: 'MZ1', mark: mark.mark });
    const before = h.openai.cancelled;
    h.openai.sock.recv({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'in_7', delta: 'one two three four' });
    await h.settle();
    expect(h.openai.cancelled).toBe(before);
  });
});
