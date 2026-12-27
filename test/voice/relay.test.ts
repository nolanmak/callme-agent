import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { Store } from '../../src/store.js';
import { loadConfig } from '../../src/config.js';
import { Service } from '../../src/service.js';
import { createLogger } from '../../src/redact.js';
import { CallLifecycle } from '../../src/lifecycle.js';
import { RelaySession, relayTwiml } from '../../src/voice/relay.js';
import type { ChatLlm, LlmTurn, LlmHistory } from '../../src/voice/llm.js';
import { FakeTelephony, FakeClock } from '../helpers/fakes.js';
import { tempDir, writeConfig } from '../helpers/tmp.js';
import { voiceLayerContract, type Harness, type ScriptStep } from './contract.js';
import { describe, it, expect } from 'vitest';

class FakeLlm implements ChatLlm {
  steps: ScriptStep[] = [];
  histories: LlmHistory[] = [];
  instructions = '';
  aborted = false;
  async turn(instructions: string, history: LlmHistory, o: { signal: AbortSignal; onText: (t: string) => void }): Promise<LlmTurn> {
    this.instructions = instructions;
    this.histories.push(JSON.parse(JSON.stringify(history)));
    if (o.signal.aborted) this.aborted = true;
    o.signal.addEventListener('abort', () => { this.aborted = true; });
    const step = this.steps.shift() ?? { say: '' };
    if (step.fail) throw new Error('model exploded');
    if (step.say) for (const w of step.say.match(/\S+\s*/g) ?? []) o.onText(w);
    const tools = (step.tools ?? []).map((t, i) => ({ id: `tu_${this.histories.length}_${i}`, name: t.name, input: t.input }));
    return { assistantContent: [...(step.say ? [{ type: 'text', text: step.say }] : []), ...tools.map((t) => ({ type: 'tool_use', ...t }))], text: step.say ?? '', toolUses: tools };
  }
}

class FakeWs extends EventEmitter {
  sent: Array<Record<string, unknown>> = [];
  readyState = 1;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.emit('close'); }
}

async function makeRelay(): Promise<Harness & { ws: FakeWs; llm: FakeLlm }> {
  const dir = tempDir();
  const cfg = loadConfig(writeConfig(dir));
  const store = Store.open(join(dir, 'c.db'));
  const clock = new FakeClock();
  const tel = new FakeTelephony();
  const svc = new Service({ store, config: () => cfg, telephony: tel, now: clock.now, log: createLogger(() => {}) });
  const life = new CallLifecycle({ store, svc, telephony: tel, now: clock.now, log: createLogger(() => {}), config: () => cfg, connectVoice: () => '' });
  const { call_id } = await svc.call({ request_id: 'r', reason: 'Deploy v2 to prod', brief: 'We are about to deploy v2. Tests pass.', questions: ['Ship it today?', 'Which region first?'] });
  store.setState(call_id, 'in_progress', { answeredAt: clock.t });
  const call = store.getCall(call_id)!;
  const llm = new FakeLlm();
  const ws = new FakeWs();
  const session = new RelaySession({ ws: ws as never, call, svc, store, llm, log: createLogger(() => {}), endDelayMs: () => 0 });
  ws.emit('message', JSON.stringify({ type: 'setup', callSid: call.sid }));
  const settle = () => session.idle();
  return {
    svc, store, call, ws, llm,
    script: (s) => { llm.steps.push(...s); },
    ownerSays: async (text) => { ws.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: text, last: true })); await settle(); },
    interrupt: async () => { ws.emit('message', JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'Hi', durationUntilInterruptMs: 300 })); },
    spoken: () => ws.sent.filter((m) => m.type === 'text').map((m) => m.token as string),
    sessionEnded: () => ws.sent.some((m) => m.type === 'end'),
    instructions: () => llm.instructions || session.instructions,
    lastModelInput: () => { const h = llm.histories.at(-1) ?? []; const u = [...h].reverse().find((m) => m.role === 'user'); return JSON.stringify(u?.content ?? ''); },
    aborted: () => llm.aborted,
    settle,
    advance: async (seconds) => { clock.advance(seconds * 1000); await life.tick(); await settle(); },
  };
}

voiceLayerContract('relay', makeRelay);

describe('relay specifics (D4, D5, D15)', () => {
  it('TwiML connects ConversationRelay to the per-call token URL with a generic greeting', async () => {
    const h = await makeRelay();
    const xml = relayTwiml(h.call, 'https://example.ts.net');
    expect(xml).toContain(`url="wss://example.ts.net/twilio/relay/${h.call.id}/${h.call.token}"`);
    expect(xml).toMatch(/welcomeGreeting="Hi, it&apos;s your coding agent\. Got a minute\?"/);
    expect(xml).not.toContain('Deploy');
    expect(xml).not.toContain('deploy');
  });

  it('streams text tokens and marks the last one', async () => {
    const h = await makeRelay();
    h.script([{ say: 'One two three.' }]);
    await h.ownerSays('hi');
    const texts = h.ws.sent.filter((m) => m.type === 'text');
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.at(-1)!.last).toBe(true);
    expect(texts.slice(0, -1).every((m) => m.last === false)).toBe(true);
  });

  it('ignores partial prompts (last: false)', async () => {
    const h = await makeRelay();
    h.ws.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'Ye', last: false }));
    await h.settle();
    expect(h.llm.histories).toHaveLength(0);
  });

  it('an interrupt aborts the in-flight turn and history stays append-only (a note is added, nothing rewritten)', async () => {
    const h = await makeRelay();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const orig = h.llm.turn.bind(h.llm);
    h.llm.turn = async (ins, hist, o) => { await gate; return orig(ins, hist, o); };
    h.script([{ say: 'A long answer that gets cut off.' }, { say: 'Sure, go ahead.' }]);
    h.ws.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'Tell me everything', last: true }));
    await new Promise((r) => setTimeout(r, 5));
    await h.interrupt();
    release();
    await h.settle();
    expect(h.llm.aborted).toBe(true);
    h.llm.turn = orig;
    await h.ownerSays('Wait, stop.');
    const last = h.llm.histories.at(-1)!;
    const prev = h.llm.histories.at(-2) ?? [];
    expect(JSON.stringify(last.slice(0, prev.length))).toBe(JSON.stringify(prev));
    expect(JSON.stringify(last)).toMatch(/interrupted/);
  });

  it('a websocket close without end leaves the call to the status callback (no outcome forced)', async () => {
    const h = await makeRelay();
    h.ws.close();
    await h.settle();
    expect(h.store.getCall(h.call.id)!.state).toBe('in_progress');
  });
});
