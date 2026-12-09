import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, closeSync, openSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export type State = 'dialing' | 'uncertain' | 'ringing' | 'in_progress' | 'ended';
export type Outcome = 'completed' | 'voicemail' | 'no_answer' | 'line_busy' | 'failed' | 'canceled' | 'time_limit' | 'interrupted' | 'error';
export type Voice = 'relay' | 'realtime';

export interface CallRow {
  id: string;
  requestId: string;
  payloadHash: string;
  reason: string;
  brief: string;
  questions: string[];
  state: State;
  outcome: Outcome | null;
  token: string;
  sid: string | null;
  voice: Voice;
  timeLimitS: number;
  createdAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  durationS: number | null;
  summary: string | null;
}

export interface CallEvent { seq: number; ts: number; type: string; [k: string]: unknown }

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function ulid(now = Date.now()): string {
  let t = now, time = '';
  for (let i = 0; i < 10; i++) { time = CROCKFORD[t % 32] + time; t = Math.floor(t / 32); }
  const r = randomBytes(16);
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[r[i]! % 32];
  return time + rand;
}

const REQUEST_TTL_MS = 24 * 3600_000;
const CONTENT_TTL_MS = 7 * 86400_000;
const LEDGER_TTL_MS = 2 * 86400_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
  reason TEXT NOT NULL, brief TEXT NOT NULL, questions TEXT NOT NULL,
  state TEXT NOT NULL, outcome TEXT, token TEXT NOT NULL, sid TEXT UNIQUE, voice TEXT NOT NULL,
  time_limit_s INTEGER NOT NULL, created_at INTEGER NOT NULL, answered_at INTEGER,
  ended_at INTEGER, duration_s INTEGER, summary TEXT, purged INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  call_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (call_id, seq)
);
CREATE TABLE IF NOT EXISTS dial_attempts (call_id TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS requests (request_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, call_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS calls_state ON calls(state);
`;

interface Raw { [k: string]: unknown }

function toCall(r: Raw): CallRow {
  return {
    id: r.id as string, requestId: r.request_id as string, payloadHash: r.payload_hash as string,
    reason: r.reason as string, brief: r.brief as string, questions: JSON.parse(r.questions as string),
    state: r.state as State, outcome: (r.outcome as Outcome) ?? null, token: r.token as string,
    sid: (r.sid as string) ?? null, voice: r.voice as Voice, timeLimitS: r.time_limit_s as number,
    createdAt: r.created_at as number, answeredAt: (r.answered_at as number) ?? null,
    endedAt: (r.ended_at as number) ?? null, durationS: (r.duration_s as number) ?? null, summary: (r.summary as string) ?? null,
  };
}

export interface NewCall {
  requestId: string; payloadHash: string; reason: string; brief: string; questions: string[];
  token: string; voice: Voice; timeLimitS: number; now: number;
}

/** D19 call store. One home per fact: transcript, answers and escalations derive from events. */
export class Store {
  private constructor(private readonly db: DatabaseSync) {}

  static open(path: string): Store {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
    chmodSync(path, 0o600);
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    db.exec(SCHEMA);
    return new Store(db);
  }

  close(): void { this.db.close(); }

  /** Runs fn in an IMMEDIATE transaction, so check-then-insert is atomic. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  createCall(c: NewCall): string {
    const id = 'c_' + ulid(c.now);
    this.db.prepare(`INSERT INTO calls (id, request_id, payload_hash, reason, brief, questions, state, token, voice, time_limit_s, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'dialing', ?, ?, ?, ?)`)
      .run(id, c.requestId, c.payloadHash, c.reason, c.brief, JSON.stringify(c.questions), c.token, c.voice, c.timeLimitS, c.now);
    this.db.prepare('INSERT OR REPLACE INTO requests (request_id, payload_hash, call_id, created_at) VALUES (?, ?, ?, ?)')
      .run(c.requestId, c.payloadHash, id, c.now);
    return id;
  }

  getCall(id: string): CallRow | null {
    const r = this.db.prepare('SELECT * FROM calls WHERE id = ?').get(id) as Raw | undefined;
    return r ? toCall(r) : null;
  }

  callBySid(sid: string): CallRow | null {
    const r = this.db.prepare('SELECT * FROM calls WHERE sid = ?').get(sid) as Raw | undefined;
    return r ? toCall(r) : null;
  }

  activeCall(): CallRow | null {
    const r = this.db.prepare(`SELECT * FROM calls WHERE state != 'ended' ORDER BY created_at LIMIT 1`).get() as Raw | undefined;
    return r ? toCall(r) : null;
  }

  nonEndedCalls(): CallRow[] {
    return (this.db.prepare(`SELECT * FROM calls WHERE state != 'ended'`).all() as Raw[]).map(toCall);
  }

  findRequest(requestId: string, now: number): { callId: string; payloadHash: string } | null {
    const r = this.db.prepare('SELECT call_id, payload_hash, created_at FROM requests WHERE request_id = ?').get(requestId) as Raw | undefined;
    if (!r || now - (r.created_at as number) > REQUEST_TTL_MS) return null;
    return { callId: r.call_id as string, payloadHash: r.payload_hash as string };
  }

  setState(id: string, state: Exclude<State, 'ended'>, extra: { sid?: string; answeredAt?: number } = {}): void {
    this.db.prepare(`UPDATE calls SET state = ?, sid = COALESCE(?, sid), answered_at = COALESCE(?, answered_at) WHERE id = ? AND state != 'ended'`)
      .run(state, extra.sid ?? null, extra.answeredAt ?? null, id);
  }

  setSummary(id: string, summary: string): void {
    this.db.prepare('UPDATE calls SET summary = ? WHERE id = ?').run(summary, id);
  }

  /** Ends a call once. Returns false (and changes nothing) if it was already ended. */
  endCall(id: string, outcome: Outcome, now: number, durationS: number | null): boolean {
    return this.tx(() => {
      const res = this.db.prepare(`UPDATE calls SET state = 'ended', outcome = ?, ended_at = ?, duration_s = ? WHERE id = ? AND state != 'ended'`)
        .run(outcome, now, durationS, id);
      if (Number(res.changes) === 0) return false;
      this.appendEventRaw(id, 'ended', { outcome }, now);
      return true;
    });
  }

  /** Corrects the duration after a late final callback, without touching the outcome. */
  setDuration(id: string, durationS: number): void {
    this.db.prepare('UPDATE calls SET duration_s = ? WHERE id = ?').run(durationS, id);
  }

  appendEvent(callId: string, type: string, data: Record<string, unknown>, now: number): number {
    return this.tx(() => this.appendEventRaw(callId, type, data, now));
  }

  private appendEventRaw(callId: string, type: string, data: Record<string, unknown>, now: number): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE call_id = ?').get(callId) as Raw;
    const seq = (r.m as number) + 1;
    this.db.prepare('INSERT INTO events (call_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)').run(callId, seq, now, type, JSON.stringify(data));
    return seq;
  }

  eventsAfter(callId: string, cursor: number): CallEvent[] {
    const rows = this.db.prepare('SELECT seq, ts, type, data FROM events WHERE call_id = ? AND seq > ? ORDER BY seq').all(callId, cursor) as Raw[];
    return rows.map((r) => ({ seq: r.seq as number, ts: r.ts as number, type: r.type as string, ...JSON.parse(r.data as string) }));
  }

  recordDialAttempt(callId: string, ts: number): void {
    this.db.prepare('INSERT INTO dial_attempts (call_id, ts) VALUES (?, ?)').run(callId, ts);
  }

  dialAttemptsSince(ts: number): number[] {
    return (this.db.prepare('SELECT ts FROM dial_attempts WHERE ts >= ? ORDER BY ts').all(ts) as Raw[]).map((r) => r.ts as number);
  }

  /** Calls created at or after ts, with their recorded duration. */
  callsSince(ts: number): Array<{ createdAt: number; durationS: number | null }> {
    return (this.db.prepare('SELECT created_at, duration_s FROM calls WHERE created_at >= ?').all(ts) as Raw[])
      .map((r) => ({ createdAt: r.created_at as number, durationS: (r.duration_s as number) ?? null }));
  }

  isDisabled(): boolean {
    const r = this.db.prepare(`SELECT value FROM settings WHERE key = 'disabled'`).get() as Raw | undefined;
    return r?.value === '1';
  }

  setDisabled(on: boolean): void {
    this.db.prepare(`INSERT INTO settings (key, value) VALUES ('disabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(on ? '1' : '0');
  }

  /** D19 retention: content 7 days after ended; ledger and request ids after 2 days. */
  purge(now: number): void {
    this.tx(() => {
      const old = this.db.prepare(`SELECT id FROM calls WHERE state = 'ended' AND purged = 0 AND ended_at < ?`).all(now - CONTENT_TTL_MS) as Raw[];
      for (const r of old) {
        this.db.prepare(`UPDATE calls SET reason = '', brief = '', questions = '[]', summary = NULL, purged = 1 WHERE id = ?`).run(r.id as string);
        this.db.prepare(`UPDATE events SET data = '{}' WHERE call_id = ? AND type IN ('utterance', 'question', 'answer', 'reply')`).run(r.id as string);
      }
      this.db.prepare('DELETE FROM dial_attempts WHERE ts < ?').run(now - LEDGER_TTL_MS);
      this.db.prepare('DELETE FROM requests WHERE created_at < ?').run(now - LEDGER_TTL_MS);
    });
  }
}
