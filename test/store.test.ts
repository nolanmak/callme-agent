import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { Store } from '../src/store.js';
import { tempDir } from './helpers/tmp.js';

const base = { payloadHash: 'h', reason: 'r', brief: 'private brief', questions: ['q1'], token: 'tok', voice: 'relay' as const, timeLimitS: 900 };

describe('Store (D19)', () => {
  it('creates the database file 0600 inside a 0700 directory', () => {
    const dir = join(tempDir(), 'state');
    Store.open(join(dir, 'calls.db'));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'calls.db')).mode & 0o777).toBe(0o600);
  });

  it('appends events with per-call increasing seq and reads them after a cursor', () => {
    const s = Store.open(join(tempDir(), 'c.db'));
    const id = s.createCall({ ...base, requestId: 'r1', now: 1 });
    s.appendEvent(id, 'dialing', {}, 2);
    s.appendEvent(id, 'ringing', {}, 3);
    s.appendEvent(id, 'utterance', { speaker: 'owner', text: 'hi' }, 4);
    expect(s.eventsAfter(id, 0).map((e) => [e.seq, e.type])).toEqual([[1, 'dialing'], [2, 'ringing'], [3, 'utterance']]);
    expect(s.eventsAfter(id, 2)).toEqual([{ seq: 3, ts: 4, type: 'utterance', speaker: 'owner', text: 'hi' }]);
  });

  it('mints call ids with the c_ prefix', () => {
    const s = Store.open(join(tempDir(), 'c.db'));
    expect(s.createCall({ ...base, requestId: 'r', now: 1 })).toMatch(/^c_[0-9A-Z]{26}$/);
  });

  it('endCall emits exactly one ended event, even if called twice', () => {
    const s = Store.open(join(tempDir(), 'c.db'));
    const id = s.createCall({ ...base, requestId: 'r', now: 1 });
    expect(s.endCall(id, 'completed', 10, 5)).toBe(true);
    expect(s.endCall(id, 'failed', 11, 0)).toBe(false);
    const ended = s.eventsAfter(id, 0).filter((e) => e.type === 'ended');
    expect(ended).toEqual([{ seq: 1, ts: 10, type: 'ended', outcome: 'completed' }]);
    expect(s.getCall(id)?.outcome).toBe('completed');
  });

  it('remembers request ids and finds them again', () => {
    const s = Store.open(join(tempDir(), 'c.db'));
    const id = s.createCall({ ...base, requestId: 'req-1', now: 1 });
    expect(s.findRequest('req-1', 2)).toEqual({ callId: id, payloadHash: 'h' });
    expect(s.findRequest('req-1', 1 + 25 * 3600_000)).toBeNull(); // 24 h replay window
  });

  it('purges call content 7 days after ended but keeps the row and outcome', () => {
    const s = Store.open(join(tempDir(), 'c.db'));
    const id = s.createCall({ ...base, requestId: 'r', now: 1 });
    s.appendEvent(id, 'utterance', { speaker: 'owner', text: 'secret words' }, 2);
    s.endCall(id, 'completed', 3, 1);
    s.purge(3 + 6 * 86400_000);
    expect(s.getCall(id)?.brief).toBe('private brief');
    s.purge(3 + 8 * 86400_000);
    const c = s.getCall(id)!;
    expect(c.brief).toBe('');
    expect(c.questions).toEqual([]);
    expect(c.outcome).toBe('completed');
    expect(JSON.stringify(s.eventsAfter(id, 0))).not.toContain('secret words');
  });
});
