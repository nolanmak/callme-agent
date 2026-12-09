import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { Service } from '../src/service.js';
import { createLogger } from '../src/redact.js';
import { CallLifecycle } from '../src/lifecycle.js';
import { FakeTelephony, FakeClock } from './helpers/fakes.js';
import { tempDir, writeConfig } from './helpers/tmp.js';

async function setup() {
  const dir = tempDir();
  const cfg = loadConfig(writeConfig(dir));
  const store = Store.open(join(dir, 'c.db'));
  const tel = new FakeTelephony();
  const clock = new FakeClock();
  const log = createLogger(() => {});
  const svc = new Service({ store, config: () => cfg, telephony: tel, now: clock.now, log });
  const life = new CallLifecycle({ store, svc, telephony: tel, now: clock.now, log, config: () => cfg, connectVoice: () => '' });
  const delivered: Array<[string, string]> = [];
  svc.events.on('deliver', (callId: string, text: string) => delivered.push([callId, text]));
  const { call_id } = await svc.call({ request_id: 'r', reason: 'R', brief: 'b', questions: [] });
  store.setState(call_id, 'in_progress', { answeredAt: clock.t });
  return { svc, store, clock, life, call_id, delivered };
}

describe('escalation (D1, D8)', () => {
  it('escalate emits a question event with a minted question_id', async () => {
    const { svc, store, call_id } = await setup();
    expect(svc.escalate(call_id, 'What is the error rate?')).toBe('q_1');
    expect(svc.escalate(call_id, 'And latency?')).toBe('q_2');
    expect(store.eventsAfter(call_id, 0).filter((e) => e.type === 'question')).toMatchObject([
      { question_id: 'q_1', text: 'What is the error rate?' }, { question_id: 'q_2', text: 'And latency?' }]);
  });

  it('reply records the answer and hands it to the voice layer through deliver', async () => {
    const { svc, call_id, delivered } = await setup();
    const q = svc.escalate(call_id, 'Error rate?');
    expect(await svc.reply({ call_id, question_id: q, text: '0.2 percent' })).toEqual({ delivered: true });
    expect(delivered).toEqual([[call_id, expect.stringContaining('0.2 percent')]]);
    expect((await svc.result({ call_id })).escalations).toEqual([{ question_id: q, question: 'Error rate?', reply: '0.2 percent', status: 'replied' }]);
  });

  it('a duplicate reply, an unknown question or a reply on an ended call is question_closed', async () => {
    const { svc, call_id } = await setup();
    const q = svc.escalate(call_id, 'Error rate?');
    await svc.reply({ call_id, question_id: q, text: 'a' });
    await expect(svc.reply({ call_id, question_id: q, text: 'b' })).rejects.toMatchObject({ code: 'question_closed' });
    await expect(svc.reply({ call_id, question_id: 'q_9', text: 'b' })).rejects.toMatchObject({ code: 'question_closed' });
    const q2 = svc.escalate(call_id, 'Another?');
    await svc.end({ call_id });
    await expect(svc.reply({ call_id, question_id: q2, text: 'late' })).rejects.toMatchObject({ code: 'question_closed' });
  });

  it('validates reply text length', async () => {
    const { svc, call_id } = await setup();
    const q = svc.escalate(call_id, 'x?');
    await expect(svc.reply({ call_id, question_id: q, text: 'x'.repeat(1001) })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('a question with no reply for 90 s expires: event, deliver notice, late reply is question_closed, call continues', async () => {
    const { svc, store, clock, life, call_id, delivered } = await setup();
    const q = svc.escalate(call_id, 'Error rate?');
    clock.advance(89_000);
    await life.tick();
    expect(store.eventsAfter(call_id, 0).some((e) => e.type === 'question_expired')).toBe(false);
    clock.advance(2_000);
    await life.tick();
    expect(store.eventsAfter(call_id, 0).filter((e) => e.type === 'question_expired')).toMatchObject([{ question_id: q }]);
    expect(delivered.at(-1)![1]).toMatch(/follow up after the call/);
    await expect(svc.reply({ call_id, question_id: q, text: 'late' })).rejects.toMatchObject({ code: 'question_closed' });
    expect(store.getCall(call_id)!.state).toBe('in_progress');
    await life.tick();
    expect(store.eventsAfter(call_id, 0).filter((e) => e.type === 'question_expired')).toHaveLength(1);
    expect((await svc.result({ call_id })).escalations[0]!.status).toBe('expired');
  });
});
