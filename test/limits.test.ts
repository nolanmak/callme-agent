import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { checkCallAllowed, timeLimitSeconds, localDayKey } from '../src/limits.js';
import { loadConfig, type Config } from '../src/config.js';
import { tempDir, writeConfig, VALID_TOML } from './helpers/tmp.js';

const MIN = 60_000;
// 2026-12-08 15:00 America/New_York
const T0 = Date.parse('2026-12-08T20:00:00Z');

function setup(extraToml = '') {
  const dir = tempDir();
  const cfg = loadConfig(writeConfig(dir, VALID_TOML + extraToml));
  const store = Store.open(join(dir, 'calls.db'));
  return { dir, cfg, store };
}

function placeEndedCall(store: Store, at: number, durationS = 0) {
  const id = store.createCall({ requestId: `r${at}${Math.random()}`, payloadHash: 'h', reason: 'r', brief: 'b', questions: [], token: 't', voice: 'relay', timeLimitS: 900, now: at });
  store.recordDialAttempt(id, at);
  store.endCall(id, 'completed', at + durationS * 1000, durationS);
  return id;
}

describe('limits (D7)', () => {
  it('allows a call when nothing is in the way', () => {
    const { cfg, store } = setup();
    expect(checkCallAllowed(store, cfg, T0)).toBeNull();
  });

  it('refuses while disabled, and disabled survives reopening the store', () => {
    const { cfg, store, dir } = setup();
    store.setDisabled(true);
    store.close();
    const again = Store.open(join(dir, 'calls.db'));
    expect(checkCallAllowed(again, cfg, T0)?.code).toBe('disabled');
  });

  it('refuses a second call while one is not ended', () => {
    const { cfg, store } = setup();
    store.createCall({ requestId: 'a', payloadHash: 'h', reason: 'r', brief: 'b', questions: [], token: 't', voice: 'relay', timeLimitS: 900, now: T0 });
    expect(checkCallAllowed(store, cfg, T0)?.code).toBe('call_in_progress');
  });

  it('allows 3 dial attempts in a rolling 10 minutes, then rate_limited with retry_after in seconds', () => {
    const { cfg, store } = setup();
    placeEndedCall(store, T0 - 9 * MIN);
    placeEndedCall(store, T0 - 5 * MIN);
    placeEndedCall(store, T0 - 1 * MIN);
    const err = checkCallAllowed(store, cfg, T0);
    expect(err?.code).toBe('rate_limited');
    expect(err?.retryAfter).toBe(60); // oldest attempt leaves the window in 1 minute
    expect(checkCallAllowed(store, cfg, T0 + 61_000)).toBeNull();
  });

  it('limit counters persist across a daemon restart (store reopen)', () => {
    const { cfg, store, dir } = setup();
    for (const m of [3, 2, 1]) placeEndedCall(store, T0 - m * MIN);
    store.close();
    expect(checkCallAllowed(Store.open(join(dir, 'calls.db')), cfg, T0)?.code).toBe('rate_limited');
  });

  it('caps dial attempts per local calendar day (daily_dials)', () => {
    const { cfg, store } = setup('\n[limits]\ndaily_dials = 2\ndials_per_10_min = 10\n');
    placeEndedCall(store, T0 - 120 * MIN);
    placeEndedCall(store, T0 - 60 * MIN);
    expect(checkCallAllowed(store, cfg, T0)?.code).toBe('daily_cap');
  });

  it('counts the day in the configured timezone, not UTC', () => {
    const { cfg, store } = setup('\n[limits]\ndaily_dials = 1\n');
    // 2026-12-09 03:00Z is still 2026-12-08 in New York, 22:00 local.
    const lateLocal = Date.parse('2026-12-09T03:00:00Z');
    placeEndedCall(store, T0);
    expect(localDayKey(lateLocal, 'America/New_York')).toBe('2026-12-08');
    expect(checkCallAllowed(store, cfg, lateLocal)?.code).toBe('daily_cap');
    expect(checkCallAllowed(store, cfg, Date.parse('2026-12-09T06:00:00Z'))).toBeNull();
  });

  it('caps connected minutes per day and shrinks the per-call time limit to what remains', () => {
    const { cfg, store } = setup();
    placeEndedCall(store, T0 - 120 * MIN, 25 * 60);
    expect(timeLimitSeconds(store, cfg, T0)).toBe(5 * 60);
    placeEndedCall(store, T0 - 60 * MIN, 4 * 60 + 30); // 29.5 minutes used, 30 s left
    expect(checkCallAllowed(store, cfg, T0)?.code).toBe('daily_cap');
  });

  it('uses max_call_minutes when plenty of the day remains', () => {
    const { cfg, store } = setup();
    expect(timeLimitSeconds(store, cfg, T0)).toBe(15 * 60);
  });

  it('applies quiet hours only when configured, including windows that wrap midnight', () => {
    const off = setup();
    expect(checkCallAllowed(off.store, off.cfg, Date.parse('2026-12-09T04:00:00Z'))).toBeNull(); // 23:00 local
    const on = setup('\n[limits]\nquiet_hours = "22:00-08:00"\n');
    expect(checkCallAllowed(on.store, on.cfg, Date.parse('2026-12-09T04:00:00Z'))?.code).toBe('quiet_hours'); // 23:00
    expect(checkCallAllowed(on.store, on.cfg, Date.parse('2026-12-09T12:30:00Z'))?.code).toBe('quiet_hours'); // 07:30
    expect(checkCallAllowed(on.store, on.cfg, Date.parse('2026-12-09T13:30:00Z'))).toBeNull(); // 08:30
  });

  it('checks in the documented order: disabled before quiet_hours before call_in_progress before rate_limited', () => {
    const { cfg, store } = setup('\n[limits]\nquiet_hours = "00:00-23:59"\n');
    store.createCall({ requestId: 'a', payloadHash: 'h', reason: 'r', brief: 'b', questions: [], token: 't', voice: 'relay', timeLimitS: 900, now: T0 });
    store.setDisabled(true);
    expect(checkCallAllowed(store, cfg, T0)?.code).toBe('disabled');
    store.setDisabled(false);
    expect(checkCallAllowed(store, cfg, T0)?.code).toBe('quiet_hours');
  });
});
