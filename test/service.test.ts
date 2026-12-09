import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { Service } from '../src/service.js';
import { createLogger } from '../src/redact.js';
import { FakeTelephony, FakeClock } from './helpers/fakes.js';
import { tempDir, writeConfig } from './helpers/tmp.js';

function setup() {
  const dir = tempDir();
  const cfg = loadConfig(writeConfig(dir));
  const store = Store.open(join(dir, 'calls.db'));
  const tel = new FakeTelephony();
  const clock = new FakeClock();
  const svc = new Service({ store, config: () => cfg, telephony: tel, now: clock.now, log: createLogger(() => {}) });
  return { store, tel, clock, svc, cfg };
}

const req = { request_id: 'r-1', reason: 'Deploy question', brief: 'We are about to deploy.', questions: ['Ship it?'] };

describe('Service.call (D8, D20)', () => {
  it('writes the intent row before the Twilio create and passes the D20 parameters', async () => {
    const { svc, tel, store } = setup();
    let seenState: string | undefined;
    tel.onCreate = (p) => { seenState = store.getCall(p.callId)?.state; };
    const r = await svc.call(req);
    expect(seenState).toBe('dialing');
    expect(r.call_id).toMatch(/^c_/);
    const p = tel.creates[0]!;
    expect(p.to).toBe('+15555550123');
    expect(p.machineDetection).toBe('Enable');
    expect(p.timeLimitS).toBe(900);
    expect(p.answerUrl).toMatch(new RegExp(`^https://example\\.ts\\.net/twilio/answer/${r.call_id}/[0-9a-f]{32}$`));
    expect(p.statusUrl).toMatch(/\/twilio\/status\//);
    expect(store.getCall(r.call_id)?.sid).toMatch(/^CA/);
  });

  it('a replay with the same request_id and payload returns the same call without dialing or counting', async () => {
    const { svc, tel, store } = setup();
    const a = await svc.call(req);
    const b = await svc.call(req);
    expect(b.call_id).toBe(a.call_id);
    expect(tel.creates).toHaveLength(1);
    expect(store.dialAttemptsSince(0)).toHaveLength(1);
  });

  it('a replay with a different payload is request_conflict', async () => {
    const { svc } = setup();
    await svc.call(req);
    await expect(svc.call({ ...req, brief: 'something else' })).rejects.toMatchObject({ code: 'request_conflict' });
  });

  it('two concurrent calls: exactly one dials, the other gets call_in_progress', async () => {
    const { svc, tel } = setup();
    const results = await Promise.allSettled([svc.call(req), svc.call({ ...req, request_id: 'r-2' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rej = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rej.reason.code).toBe('call_in_progress');
    expect(tel.creates).toHaveLength(1);
  });

  it('an uncertain create holds the slot, counts as an attempt, and never redials', async () => {
    const { svc, tel, store } = setup();
    tel.nextCreate = 'uncertain';
    const r = await svc.call(req);
    expect(r.state).toBe('uncertain');
    expect(store.dialAttemptsSince(0)).toHaveLength(1);
    tel.nextCreate = 'ok';
    await expect(svc.call({ ...req, request_id: 'r-2' })).rejects.toMatchObject({ code: 'call_in_progress' });
    expect((await svc.call(req)).state).toBe('uncertain'); // replay: no redial
    expect(tel.creates).toHaveLength(1);
  });

  it('a definite rejection ends the call as failed and frees the slot', async () => {
    const { svc, tel } = setup();
    tel.nextCreate = 'rejected';
    const r = await svc.call(req);
    expect(r.state).toBe('ended');
    expect((await svc.result({ call_id: r.call_id })).outcome).toBe('failed');
    tel.nextCreate = 'ok';
    expect((await svc.call({ ...req, request_id: 'r-2' })).state).toBe('dialing');
  });

  it('rejections are not remembered under the request_id', async () => {
    const { svc, store } = setup();
    store.setDisabled(true);
    await expect(svc.call(req)).rejects.toMatchObject({ code: 'disabled' });
    store.setDisabled(false);
    expect((await svc.call(req)).state).toBe('dialing');
  });

  it('validates sizes and requires request_id', async () => {
    const { svc } = setup();
    await expect(svc.call({ ...req, request_id: '' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(svc.call({ ...req, brief: 'x'.repeat(8193) })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(svc.call({ ...req, questions: Array(11).fill('q') })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(svc.call({ ...req, reason: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('refuses with not_configured when the config cannot load', async () => {
    const { store, tel, clock } = setup();
    const svc = new Service({ store, config: () => { throw Object.assign(new Error('missing'), { code: 'not_configured' }); }, telephony: tel, now: clock.now, log: createLogger(() => {}) });
    await expect(svc.call(req)).rejects.toMatchObject({ code: 'not_configured' });
  });
});

describe('Service.await / end / result (D8)', () => {
  it('returns events after the cursor at once, and long-polls until a new event arrives', async () => {
    const { svc, store } = setup();
    const { call_id } = await svc.call(req);
    const first = await svc.await({ call_id, wait_secs: 1 });
    expect(first.events.map((e) => e.type)).toEqual(['dialing']);
    const pending = svc.await({ call_id, cursor: first.cursor, wait_secs: 5 });
    setTimeout(() => svc.appendEvent(call_id, 'ringing', {}), 30);
    const second = await pending;
    expect(second.events.map((e) => e.type)).toEqual(['ringing']);
    expect(second.cursor).toBe(first.cursor + 1);
    expect(store.getCall(call_id)?.state).toBe('dialing');
  });

  it('clamps wait_secs to 45 and times out with no events', async () => {
    const { svc } = setup();
    const { call_id } = await svc.call(req);
    const { cursor } = await svc.await({ call_id, wait_secs: 0.05 });
    const t = Date.now();
    const r = await svc.await({ call_id, cursor, wait_secs: 0.05 });
    expect(r.events).toEqual([]);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(svc.clampWait(999)).toBe(45);
    expect(svc.clampWait(undefined)).toBe(20);
  });

  it('after ended, await returns immediately with state ended', async () => {
    const { svc } = setup();
    const { call_id } = await svc.call(req);
    await svc.end({ call_id });
    const all = await svc.await({ call_id, wait_secs: 30 });
    expect(all.state).toBe('ended');
    expect(all.outcome).toBe('canceled');
    expect(all.events.at(-1)).toMatchObject({ type: 'ended', outcome: 'canceled' });
    const again = await svc.await({ call_id, cursor: all.cursor, wait_secs: 30 });
    expect(again).toMatchObject({ state: 'ended', events: [] });
  });

  it('end is idempotent and hangs up the Twilio call', async () => {
    const { svc, tel, store } = setup();
    const { call_id } = await svc.call(req);
    await svc.end({ call_id });
    await svc.end({ call_id });
    expect(tel.hangups).toEqual([store.getCall(call_id)!.sid]);
  });

  it('end after answer is completed; before answer is canceled', async () => {
    const { svc, store } = setup();
    const { call_id } = await svc.call(req);
    store.setState(call_id, 'in_progress', { answeredAt: Date.now() });
    await svc.end({ call_id });
    expect((await svc.result({ call_id })).outcome).toBe('completed');
  });

  it('result derives answers, escalations and transcript from events', async () => {
    const { svc } = setup();
    const { call_id } = await svc.call({ ...req, questions: ['Ship it?', 'Which region?'] });
    svc.appendEvent(call_id, 'utterance', { speaker: 'assistant', text: 'Hi' });
    svc.appendEvent(call_id, 'utterance', { speaker: 'owner', text: 'Yes ship it' });
    svc.appendEvent(call_id, 'answer', { index: 0, text: 'yes' });
    svc.appendEvent(call_id, 'question', { question_id: 'q_1', text: 'What is the error rate?' });
    const r = await svc.result({ call_id });
    expect(r.answers).toEqual([{ index: 0, question: 'Ship it?', answer: 'yes' }, { index: 1, question: 'Which region?', answer: null }]);
    expect(r.escalations).toEqual([{ question_id: 'q_1', question: 'What is the error rate?', reply: null, status: 'pending' }]);
    expect(r.transcript).toEqual([{ speaker: 'assistant', text: 'Hi' }, { speaker: 'owner', text: 'Yes ship it' }]);
  });

  it('unknown call ids are unknown_call', async () => {
    const { svc } = setup();
    await expect(svc.result({ call_id: 'c_nope' })).rejects.toMatchObject({ code: 'unknown_call' });
    await expect(svc.await({ call_id: 'c_nope' })).rejects.toMatchObject({ code: 'unknown_call' });
  });
});
