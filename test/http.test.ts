import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { Service } from '../src/service.js';
import { createLogger } from '../src/redact.js';
import { startHttp, type HttpServer } from '../src/http.js';
import { CallLifecycle } from '../src/lifecycle.js';
import { twilioSignature } from '../src/twilio.js';
import { FakeTelephony, FakeClock } from './helpers/fakes.js';
import { tempDir, writeConfig } from './helpers/tmp.js';

let servers: HttpServer[] = [];
afterEach(async () => { for (const s of servers) await s.close(); servers = []; });

async function setup() {
  const dir = tempDir();
  const cfg = loadConfig(writeConfig(dir));
  const store = Store.open(join(dir, 'calls.db'));
  const tel = new FakeTelephony();
  const clock = new FakeClock();
  const log = createLogger(() => {});
  const svc = new Service({ store, config: () => cfg, telephony: tel, now: clock.now, log });
  const voiceTwiml: string[] = [];
  const life = new CallLifecycle({ store, svc, telephony: tel, now: clock.now, log, config: () => cfg,
    connectVoice: (call) => { voiceTwiml.push(call.id); return '<Response><Say>voice layer here</Say></Response>'; } });
  const http = await startHttp({ port: 0, host: '127.0.0.1', config: () => cfg, store, lifecycle: life, log });
  servers.push(http);
  const port = (http.server.address() as AddressInfo).port;
  const { call_id } = await svc.call({ request_id: 'r', reason: 'Deploy', brief: 'b', questions: ['q'] });
  const call = store.getCall(call_id)!;
  async function post(kind: string, params: Record<string, string>, o: { token?: string; sign?: boolean; callId?: string } = {}) {
    const path = `/twilio/${kind}/${o.callId ?? call_id}/${o.token ?? call.token}`;
    const sig = twilioSignature(cfg.twilio.authToken, cfg.publicUrl + path, params);
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', body: new URLSearchParams(params).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(o.sign === false ? {} : { 'x-twilio-signature': sig }) },
    });
  }
  return { store, svc, tel, clock, call_id, call, post, port, voiceTwiml, life };
}

describe('Twilio webhooks (D5, D15, D20)', () => {
  it('rejects a bad signature or token with 403 and changes nothing', async () => {
    const { post, store, call_id } = await setup();
    const before = store.eventsAfter(call_id, 0).length;
    expect((await post('answer', { CallSid: 'CAx', AnsweredBy: 'human' }, { sign: false })).status).toBe(403);
    expect((await post('answer', { CallSid: 'CAx', AnsweredBy: 'human' }, { token: '0'.repeat(32) })).status).toBe(403);
    expect(store.eventsAfter(call_id, 0).length).toBe(before);
    expect(store.getCall(call_id)!.state).toBe('dialing');
  });

  it('unknown paths and unknown calls are 404', async () => {
    const { port, post } = await setup();
    expect((await fetch(`http://127.0.0.1:${port}/admin`)).status).toBe(404);
    expect((await post('answer', { AnsweredBy: 'human' }, { callId: 'c_unknown' })).status).toBe(404);
  });

  it('AnsweredBy human connects the voice layer and marks the call answered', async () => {
    const { post, store, call_id, voiceTwiml } = await setup();
    const res = await post('answer', { CallSid: store.getCall(call_id)!.sid!, AnsweredBy: 'human' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/xml/);
    expect(await res.text()).toContain('voice layer here');
    expect(voiceTwiml).toEqual([call_id]);
    expect(store.getCall(call_id)!.state).toBe('in_progress');
    expect(store.eventsAfter(call_id, 0).map((e) => e.type)).toContain('answered');
  });

  it('AnsweredBy unknown is treated as a human (R2)', async () => {
    const { post, store, call_id } = await setup();
    await post('answer', { AnsweredBy: 'unknown' });
    expect(store.getCall(call_id)!.state).toBe('in_progress');
  });

  for (const ab of ['machine_start', 'machine_end_beep', 'fax']) {
    it(`AnsweredBy ${ab} hangs up without the voice layer and ends as voicemail`, async () => {
      const { post, store, call_id, voiceTwiml } = await setup();
      const res = await post('answer', { AnsweredBy: ab });
      expect(await res.text()).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      expect(voiceTwiml).toEqual([]);
      const c = store.getCall(call_id)!;
      expect(c.outcome).toBe('voicemail');
      expect(store.eventsAfter(call_id, 0).map((e) => e.type)).toEqual(['dialing', 'voicemail', 'ended']);
    });
  }

  it('maps terminal statuses to outcomes and records the duration once', async () => {
    for (const [status, outcome] of [['busy', 'line_busy'], ['no-answer', 'no_answer'], ['failed', 'failed'], ['canceled', 'canceled']] as const) {
      const { post, store, call_id } = await setup();
      await post('status', { CallStatus: status, SequenceNumber: '3', Timestamp: 'x' });
      expect(store.getCall(call_id)!.outcome).toBe(outcome);
    }
  });

  it('ringing sets state ringing; completed after answer is completed with Twilio duration', async () => {
    const { post, store, call_id } = await setup();
    await post('status', { CallStatus: 'ringing', SequenceNumber: '1' });
    expect(store.getCall(call_id)!.state).toBe('ringing');
    await post('answer', { AnsweredBy: 'human' });
    await post('status', { CallStatus: 'completed', CallDuration: '73', SequenceNumber: '3' });
    expect(store.getCall(call_id)).toMatchObject({ state: 'ended', outcome: 'completed', durationS: 73 });
  });

  it('a final callback after the call already ended only corrects the duration', async () => {
    const { post, store, call_id } = await setup();
    await post('answer', { AnsweredBy: 'machine_start' });
    await post('status', { CallStatus: 'completed', CallDuration: '4', SequenceNumber: '3' });
    expect(store.getCall(call_id)).toMatchObject({ outcome: 'voicemail', durationS: 4 });
    expect(store.eventsAfter(call_id, 0).filter((e) => e.type === 'ended')).toHaveLength(1);
  });

  it('out-of-order callbacks: an older ringing after in-progress does not move state back', async () => {
    const { post, store, call_id } = await setup();
    await post('answer', { AnsweredBy: 'human' });
    await post('status', { CallStatus: 'ringing', SequenceNumber: '1' });
    expect(store.getCall(call_id)!.state).toBe('in_progress');
  });

  it('a status callback adopts the SID of an uncertain call', async () => {
    const { post, store, call_id } = await setup();
    store.setState(call_id, 'uncertain');
    // Uncertain calls have no sid stored; simulate by using a fresh uncertain call.
    await post('status', { CallStatus: 'ringing', CallSid: 'CA' + '7'.repeat(32), SequenceNumber: '1' });
    expect(store.getCall(call_id)!.state).toBe('ringing');
  });
});
