import type { Config } from './config.js';
import type { Logger } from './redact.js';
import type { Service } from './service.js';
import type { CallRow, Outcome, Store } from './store.js';
import type { Telephony } from './telephony.js';

export const HANGUP_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
const UNCERTAIN_GRACE_MS = 60_000;
const WATCHDOG_GRACE_MS = 30_000;
const QUESTION_TTL_MS = 90_000;
const ACTIVE = new Set(['queued', 'initiated', 'ringing', 'in-progress']);
const TERMINAL: Record<string, Outcome> = { busy: 'line_busy', 'no-answer': 'no_answer', failed: 'failed', canceled: 'canceled', completed: 'completed' };

export interface LifecycleDeps {
  store: Store;
  svc: Service;
  telephony: Telephony;
  now: () => number;
  log: Logger;
  config: () => Config;
  /** D4: TwiML that connects the voice layer for an answered call. */
  connectVoice: (call: CallRow) => string;
}

/** D15/D20: Twilio webhooks, reconciliation, uncertain-create resolution and the watchdog. */
export class CallLifecycle {
  private lastSeq = new Map<string, number>();
  constructor(private readonly d: LifecycleDeps) {}

  /** Synchronous AMD: Twilio fetches the answer URL only after deciding human/machine (D15). */
  handleAnswer(call: CallRow, p: Record<string, string>): string {
    if (call.state === 'ended') return HANGUP_TWIML;
    if (p.CallSid && !call.sid) this.d.store.setState(call.id, call.state as 'dialing', { sid: p.CallSid });
    const ab = p.AnsweredBy ?? 'unknown';
    if (ab.startsWith('machine') || ab === 'fax') {
      this.d.svc.appendEvent(call.id, 'voicemail');
      this.d.svc.finish(call.id, 'voicemail', null);
      this.d.log.info('answered by a machine; hung up without speaking', { call_id: call.id, answered_by: ab });
      return HANGUP_TWIML;
    }
    this.d.store.setState(call.id, 'in_progress', { answeredAt: this.d.now() });
    this.d.svc.appendEvent(call.id, 'answered');
    return this.d.connectVoice(this.d.store.getCall(call.id)!);
  }

  handleStatus(call: CallRow, p: Record<string, string>): void {
    const seq = Number(p.SequenceNumber ?? NaN);
    if (Number.isFinite(seq)) {
      if (seq <= (this.lastSeq.get(call.id) ?? -1)) return;
      this.lastSeq.set(call.id, seq);
    }
    if (p.CallSid && !call.sid) this.d.store.setState(call.id, call.state === 'ended' ? 'dialing' : (call.state as 'dialing'), { sid: p.CallSid });
    const status = p.CallStatus ?? '';
    const duration = p.CallDuration !== undefined && Number.isFinite(Number(p.CallDuration)) ? Number(p.CallDuration) : null;

    if (status === 'ringing') {
      if (call.state === 'dialing' || call.state === 'uncertain') {
        this.d.store.setState(call.id, 'ringing');
        this.d.svc.appendEvent(call.id, 'ringing');
      }
      return;
    }
    const outcome = TERMINAL[status];
    if (!outcome) return;
    if (call.state === 'ended') {
      if (duration !== null) this.d.store.setDuration(call.id, duration);
      return;
    }
    let final: Outcome = outcome;
    if (status === 'completed') {
      if (call.answeredAt === null) final = 'no_answer';
      else if (duration !== null && duration >= call.timeLimitS - 1) final = 'time_limit';
    }
    this.d.svc.finish(call.id, final, duration ?? 0);
  }

  /** D20 startup: close out every non-ended call before serving. Only touches SIDs in this store. */
  async reconcile(): Promise<void> {
    for (const call of this.d.store.nonEndedCalls()) {
      try {
        if (!call.sid) { await this.resolveUncertain(call, true); continue; }
        const remote = await this.d.telephony.fetchCall(call.sid);
        if (ACTIVE.has(remote.status)) {
          await this.d.telephony.hangup(call.sid);
          const after = await this.d.telephony.fetchCall(call.sid).catch(() => remote);
          this.d.svc.finish(call.id, 'interrupted', after.duration ?? 0);
        } else {
          let o = TERMINAL[remote.status] ?? 'interrupted';
          if (o === 'completed' && call.answeredAt === null) o = 'no_answer';
          this.d.svc.finish(call.id, o, remote.duration ?? 0);
        }
      } catch (e) {
        this.d.log.error('reconcile failed; Twilio timeLimit still bounds the call', { call_id: call.id, error: e });
        this.d.svc.finish(call.id, 'interrupted', null);
      }
    }
  }

  private async resolveUncertain(call: CallRow, force: boolean): Promise<void> {
    const now = this.d.now();
    if (!force && now - call.createdAt < UNCERTAIN_GRACE_MS) return;
    const cfg = this.d.config();
    const found = (await this.d.telephony.listCalls({ to: cfg.ownerPhone, from: cfg.twilio.fromNumber, startedAfter: call.createdAt - 60_000 }))
      .filter((c) => !this.d.store.callBySid(c.sid));
    if (found.length === 1) {
      const sid = found[0]!.sid;
      this.d.store.setState(call.id, 'dialing', { sid });
      this.d.log.info('adopted the call twilio created for an uncertain request', { call_id: call.id, sid });
      if (force) {
        await this.d.telephony.hangup(sid).catch(() => {});
        this.d.svc.finish(call.id, 'interrupted', 0);
      }
      return;
    }
    this.d.log.warn('uncertain create did not resolve to exactly one call; not redialing', { call_id: call.id, candidates: found.length });
    this.d.svc.finish(call.id, 'failed', 0);
  }

  /** Periodic work: uncertain resolution and the D7 watchdog. */
  async tick(): Promise<void> {
    const now = this.d.now();
    for (const call of this.d.store.nonEndedCalls()) {
      try {
        if (call.state === 'uncertain' && !call.sid) { await this.resolveUncertain(call, false); continue; }
        for (const q of this.d.svc.pendingQuestions(call.id)) {
          if (now - q.ts >= QUESTION_TTL_MS) this.d.svc.expireQuestion(call.id, q.question_id);
        }
        const start = call.answeredAt ?? call.createdAt;
        if (call.sid && now >= start + call.timeLimitS * 1000 + WATCHDOG_GRACE_MS) {
          await this.d.telephony.hangup(call.sid).catch(() => {});
          const remote = await this.d.telephony.fetchCall(call.sid).catch(() => ({ status: 'completed', duration: null }));
          this.d.svc.finish(call.id, 'time_limit', remote.duration ?? call.timeLimitS);
        }
      } catch (e) {
        this.d.log.error('lifecycle tick failed', { call_id: call.id, error: e });
      }
    }
  }
}
