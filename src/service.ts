import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Config } from './config.js';
import { ApiError } from './errors.js';
import { checkCallAllowed, timeLimitSeconds } from './limits.js';
import type { Logger } from './redact.js';
import type { CallEvent, CallRow, Outcome, State, Store } from './store.js';
import { isUncertain, type Telephony } from './telephony.js';

export interface CallRequest { request_id: string; reason: string; brief: string; questions: string[] }
export interface AwaitResult { state: State; outcome?: Outcome; events: CallEvent[]; cursor: number }

export interface ServiceDeps {
  store: Store;
  config: () => Config;
  telephony: Telephony;
  now: () => number;
  log: Logger;
}

const LIMITS = { reason: 200, brief: 8192, questions: 10, question: 500, requestId: 200 };

export function payloadHash(r: Pick<CallRequest, 'reason' | 'brief' | 'questions'>): string {
  return createHash('sha256').update(JSON.stringify([r.reason, r.brief, r.questions])).digest('hex');
}

function validate(p: unknown): CallRequest {
  const r = (p ?? {}) as Record<string, unknown>;
  const bad = (m: string) => new ApiError('invalid_request', m);
  if (typeof r.request_id !== 'string' || !r.request_id || r.request_id.length > LIMITS.requestId) throw bad('request_id is required (1-200 chars)');
  if (typeof r.reason !== 'string' || !r.reason.trim() || r.reason.length > LIMITS.reason) throw bad(`reason is required (1-${LIMITS.reason} chars)`);
  if (typeof r.brief !== 'string' || Buffer.byteLength(r.brief) > LIMITS.brief) throw bad(`brief must be at most ${LIMITS.brief} bytes`);
  const qs = r.questions ?? [];
  if (!Array.isArray(qs) || qs.length > LIMITS.questions || qs.some((q) => typeof q !== 'string' || !q.trim() || q.length > LIMITS.question))
    throw bad(`questions must be at most ${LIMITS.questions} non-empty strings of at most ${LIMITS.question} chars`);
  return { request_id: r.request_id, reason: r.reason, brief: r.brief, questions: qs as string[] };
}

function callIdOf(p: unknown): string {
  const id = (p as { call_id?: unknown } | null)?.call_id;
  if (typeof id !== 'string' || !id) throw new ApiError('invalid_request', 'call_id is required');
  return id;
}

/** The D8 agent API, independent of transport (socket, CLI, MCP). */
export class Service {
  readonly events = new EventEmitter();
  constructor(private readonly d: ServiceDeps) { this.events.setMaxListeners(100); }

  clampWait(w: unknown): number {
    if (typeof w !== 'number' || !Number.isFinite(w)) return 20;
    return Math.min(45, Math.max(0.01, w));
  }

  private mustGet(id: string): CallRow {
    const c = this.d.store.getCall(id);
    if (!c) throw new ApiError('unknown_call', `no call with id ${id}`);
    return c;
  }

  appendEvent(callId: string, type: string, data: Record<string, unknown> = {}): number {
    const seq = this.d.store.appendEvent(callId, type, data, this.d.now());
    this.events.emit(callId);
    return seq;
  }

  /** Ends a call exactly once (D8: the daemon always emits one ended). */
  finish(callId: string, outcome: Outcome, durationS: number | null = null): boolean {
    const ok = this.d.store.endCall(callId, outcome, this.d.now(), durationS);
    if (ok) { this.events.emit(callId); this.events.emit('ended', callId); }
    return ok;
  }

  async call(params: unknown): Promise<{ call_id: string; state: State }> {
    const r = validate(params);
    const hash = payloadHash(r);
    const now = this.d.now();
    const { store } = this.d;

    const prior = store.findRequest(r.request_id, now);
    if (prior) {
      if (prior.payloadHash !== hash) throw new ApiError('request_conflict', 'request_id was already used with a different reason, brief or questions');
      return { call_id: prior.callId, state: store.getCall(prior.callId)!.state };
    }

    let cfg: Config;
    try { cfg = this.d.config(); } catch (e) {
      throw e instanceof ApiError ? e : new ApiError('not_configured', (e as Error).message);
    }

    // Check and intent write happen with no await in between, so concurrent requests can't both pass (D7, D20).
    const blocked = checkCallAllowed(store, cfg, now);
    if (blocked) throw blocked;
    const token = randomBytes(16).toString('hex');
    const timeLimitS = timeLimitSeconds(store, cfg, now);
    const callId = store.createCall({ requestId: r.request_id, payloadHash: hash, reason: r.reason, brief: r.brief, questions: r.questions, token, voice: cfg.voice, timeLimitS, now });
    store.recordDialAttempt(callId, now);
    this.appendEvent(callId, 'dialing');

    const url = (kind: string) => `${cfg.publicUrl}/twilio/${kind}/${callId}/${token}`;
    try {
      const { sid } = await this.d.telephony.createCall({
        callId, to: cfg.ownerPhone, from: cfg.twilio.fromNumber, answerUrl: url('answer'), statusUrl: url('status'),
        timeLimitS, machineDetection: 'Enable',
      });
      store.setState(callId, 'dialing', { sid });
      this.d.log.info('call created', { call_id: callId, sid });
    } catch (e) {
      if (isUncertain(e)) {
        store.setState(callId, 'uncertain');
        this.d.log.warn('call create uncertain; holding the slot, will not redial', { call_id: callId, error: e });
      } else {
        this.d.log.error('call create rejected', { call_id: callId, error: e });
        this.finish(callId, 'failed', 0);
      }
    }
    return { call_id: callId, state: store.getCall(callId)!.state };
  }

  async await(params: unknown): Promise<AwaitResult> {
    const callId = callIdOf(params);
    this.mustGet(callId);
    const p = params as { cursor?: unknown; wait_secs?: unknown };
    const cursor = typeof p.cursor === 'number' && p.cursor >= 0 ? Math.floor(p.cursor) : 0;
    const waitMs = this.clampWait(p.wait_secs) * 1000;

    const snapshot = (): AwaitResult => {
      const c = this.mustGet(callId);
      const events = this.d.store.eventsAfter(callId, cursor);
      const res: AwaitResult = { state: c.state, events, cursor: events.length ? events[events.length - 1]!.seq : cursor };
      if (c.outcome) res.outcome = c.outcome;
      return res;
    };

    const first = snapshot();
    if (first.events.length || first.state === 'ended') return first;
    return new Promise((resolve) => {
      const onEvent = () => { cleanup(); resolve(snapshot()); };
      const timer = setTimeout(onEvent, waitMs);
      const cleanup = () => { clearTimeout(timer); this.events.off(callId, onEvent); };
      this.events.on(callId, onEvent);
    });
  }

  async end(params: unknown): Promise<{ state: State }> {
    const callId = callIdOf(params);
    const c = this.mustGet(callId);
    if (c.state === 'ended') return { state: 'ended' };
    if (c.sid) {
      try { await this.d.telephony.hangup(c.sid); } catch (e) { this.d.log.warn('hangup failed; Twilio timeLimit still bounds the call', { call_id: callId, error: e }); }
    }
    const now = this.d.now();
    const answered = c.answeredAt !== null;
    this.finish(callId, answered ? 'completed' : 'canceled', answered ? Math.round((now - c.answeredAt!) / 1000) : 0);
    return { state: 'ended' };
  }

  /** D1: the voice layer's ask_agent tool. Returns the minted question_id. */
  escalate(callId: string, text: string): string {
    const n = this.d.store.eventsAfter(callId, 0).filter((e) => e.type === 'question').length + 1;
    const questionId = `q_${n}`;
    this.appendEvent(callId, 'question', { question_id: questionId, text: text.slice(0, 1000) });
    return questionId;
  }

  /** Pending escalations: asked, not replied, not expired. */
  pendingQuestions(callId: string): Array<{ question_id: string; ts: number }> {
    const ev = this.d.store.eventsAfter(callId, 0);
    const closed = new Set(ev.filter((e) => e.type === 'reply' || e.type === 'question_expired').map((e) => e.question_id as string));
    return ev.filter((e) => e.type === 'question' && !closed.has(e.question_id as string)).map((e) => ({ question_id: e.question_id as string, ts: e.ts }));
  }

  async reply(params: unknown): Promise<{ delivered: true }> {
    const callId = callIdOf(params);
    const c = this.mustGet(callId);
    const p = params as { question_id?: unknown; text?: unknown };
    if (typeof p.question_id !== 'string' || !p.question_id) throw new ApiError('invalid_request', 'question_id is required');
    if (typeof p.text !== 'string' || !p.text.trim() || p.text.length > 1000) throw new ApiError('invalid_request', 'text is required (1-1000 chars)');
    if (c.state === 'ended' || !this.pendingQuestions(callId).some((q) => q.question_id === p.question_id))
      throw new ApiError('question_closed', `question ${p.question_id} is not open (already answered, expired, unknown, or the call ended)`);
    this.appendEvent(callId, 'reply', { question_id: p.question_id, text: p.text });
    this.events.emit('deliver', callId, `The agent answered the owner's question (${p.question_id}): ${p.text}`);
    return { delivered: true };
  }

  /** D8 liveness: called by the lifecycle tick for questions older than 90 s. */
  expireQuestion(callId: string, questionId: string): void {
    this.appendEvent(callId, 'question_expired', { question_id: questionId });
    this.events.emit('deliver', callId, `The agent has not answered question ${questionId}. Tell the owner the agent will follow up after the call, then continue.`);
  }

  async result(params: unknown) {
    const callId = callIdOf(params);
    const c = this.mustGet(callId);
    const events = this.d.store.eventsAfter(callId, 0);
    const answers = c.questions.map((question, index) => {
      const a = events.filter((e) => e.type === 'answer' && e.index === index).at(-1);
      return { index, question, answer: (a?.text as string | undefined) ?? null };
    });
    const escalations = events.filter((e) => e.type === 'question').map((q) => {
      const reply = events.find((e) => e.type === 'reply' && e.question_id === q.question_id);
      const expired = events.some((e) => e.type === 'question_expired' && e.question_id === q.question_id);
      return {
        question_id: q.question_id as string, question: q.text as string,
        reply: (reply?.text as string | undefined) ?? null,
        status: reply ? 'replied' : expired ? 'expired' : c.state === 'ended' ? 'expired' : 'pending',
      };
    });
    const transcript = events.filter((e) => e.type === 'utterance').map((e) => ({ speaker: e.speaker as string, text: e.text as string }));
    return {
      call_id: c.id, state: c.state,
      ...(c.outcome ? { outcome: c.outcome } : {}),
      ...(c.durationS !== null ? { duration_s: c.durationS } : {}),
      ...(c.summary ? { summary: c.summary } : {}),
      answers, escalations, transcript,
    };
  }
}
