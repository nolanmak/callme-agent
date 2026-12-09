import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { Service } from '../src/service.js';
import { createLogger } from '../src/redact.js';
import { CallLifecycle } from '../src/lifecycle.js';
import { FakeTelephony, FakeClock } from './helpers/fakes.js';
import { tempDir, writeConfig } from './helpers/tmp.js';

function setup() {
  const dir = tempDir();
  const cfg = loadConfig(writeConfig(dir));
  const dbPath = join(dir, 'calls.db');
  const store = Store.open(dbPath);
  const tel = new FakeTelephony();
  const clock = new FakeClock();
  const log = createLogger(() => {});
  const svc = new Service({ store, config: () => cfg, telephony: tel, now: clock.now, log });
  const life = new CallLifecycle({ store, svc, telephony: tel, now: clock.now, log, config: () => cfg, connectVoice: () => '<Response/>' });
  return { dir, dbPath, cfg, store, tel, clock, svc, life, log };
}
const req = { request_id: 'r', reason: 'Deploy', brief: 'b', questions: [] };

describe('startup reconciliation (D20)', () => {
  it('a call still live at Twilio after a daemon restart is hung up and ends as interrupted', async () => {
    const { svc, store, tel, life } = setup();
    const { call_id } = await svc.call(req);
    store.setState(call_id, 'in_progress', { answeredAt: 1 });
    const sid = store.getCall(call_id)!.sid!;
    tel.fetched[sid] = { status: 'in-progress', duration: null };
    await life.reconcile();
    expect(tel.hangups).toEqual([sid]);
    expect(store.getCall(call_id)!.outcome).toBe('interrupted');
  });

  it('a call that finished while the daemon was down takes Twilio\'s outcome and duration', async () => {
    const { svc, store, tel, life } = setup();
    const { call_id } = await svc.call(req);
    store.setState(call_id, 'in_progress', { answeredAt: 1 });
    tel.fetched[store.getCall(call_id)!.sid!] = { status: 'completed', duration: 61 };
    await life.reconcile();
    expect(store.getCall(call_id)).toMatchObject({ outcome: 'completed', durationS: 61 });
    expect(tel.hangups).toEqual([]);
  });

  it('only touches SIDs in its own store (D11)', async () => {
    const { life, tel } = setup();
    tel.listed = [{ sid: 'CA' + '9'.repeat(32), startTime: Date.now() }];
    await life.reconcile();
    expect(tel.hangups).toEqual([]);
  });
});

describe('uncertain creates (D20)', () => {
  it('adopts exactly one unknown matching call found by listing, and never redials', async () => {
    const { svc, store, tel, life, clock } = setup();
    tel.nextCreate = 'uncertain';
    const { call_id } = await svc.call(req);
    clock.advance(61_000);
    tel.listed = [{ sid: 'CA' + '5'.repeat(32), startTime: clock.t - 60_000 }];
    await life.tick();
    expect(store.getCall(call_id)!.sid).toBe('CA' + '5'.repeat(32));
    expect(store.getCall(call_id)!.state).toBe('dialing');
    expect(tel.creates).toHaveLength(1);
  });

  it('with no match after 60 s the call ends as failed and the slot frees', async () => {
    const { svc, store, tel, life, clock } = setup();
    tel.nextCreate = 'uncertain';
    const { call_id } = await svc.call(req);
    clock.advance(30_000);
    await life.tick();
    expect(store.getCall(call_id)!.state).toBe('uncertain');
    clock.advance(31_000);
    tel.listed = [];
    await life.tick();
    expect(store.getCall(call_id)!.outcome).toBe('failed');
    expect(tel.creates).toHaveLength(1);
  });

  it('with two candidate matches it does not guess', async () => {
    const { svc, store, tel, life, clock } = setup();
    tel.nextCreate = 'uncertain';
    const { call_id } = await svc.call(req);
    clock.advance(61_000);
    tel.listed = [{ sid: 'CA' + '1'.repeat(32), startTime: clock.t - 50_000 }, { sid: 'CA' + '2'.repeat(32), startTime: clock.t - 40_000 }];
    await life.tick();
    expect(store.getCall(call_id)!.outcome).toBe('failed');
    expect(store.getCall(call_id)!.sid).toBeNull();
  });
});

describe('watchdog (D7)', () => {
  it('hangs up at the time limit + 30 s and ends as time_limit', async () => {
    const { svc, store, tel, life, clock } = setup();
    const { call_id } = await svc.call(req);
    store.setState(call_id, 'in_progress', { answeredAt: clock.t });
    const limit = store.getCall(call_id)!.timeLimitS;
    clock.advance(limit * 1000 + 29_000);
    await life.tick();
    expect(store.getCall(call_id)!.state).toBe('in_progress');
    clock.advance(2_000);
    tel.fetched[store.getCall(call_id)!.sid!] = { status: 'completed', duration: limit };
    await life.tick();
    expect(tel.hangups).toHaveLength(1);
    expect(store.getCall(call_id)).toMatchObject({ outcome: 'time_limit', durationS: limit });
  });
});
