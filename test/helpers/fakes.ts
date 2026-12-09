import type { Telephony, CreateCallParams } from '../../src/telephony.js';

export class FakeTelephony implements Telephony {
  creates: CreateCallParams[] = [];
  hangups: string[] = [];
  fetched: Record<string, { status: string; duration: number | null }> = {};
  listed: Array<{ sid: string; startTime: number }> = [];
  nextCreate: 'ok' | 'uncertain' | 'rejected' = 'ok';
  onCreate?: (p: CreateCallParams) => void;
  private n = 0;

  async createCall(p: CreateCallParams): Promise<{ sid: string }> {
    this.creates.push(p);
    this.onCreate?.(p);
    if (this.nextCreate === 'uncertain') throw Object.assign(new Error('socket hang up'), { uncertain: true });
    if (this.nextCreate === 'rejected') throw Object.assign(new Error('Twilio 400: invalid To'), { uncertain: false });
    this.n += 1;
    return { sid: 'CA' + String(this.n).padStart(32, '0') };
  }
  twimls: Array<[string, string]> = [];
  async hangup(sid: string): Promise<void> { this.hangups.push(sid); }
  async updateTwiml(sid: string, twiml: string): Promise<void> { this.twimls.push([sid, twiml]); }
  async fetchCall(sid: string) { return this.fetched[sid] ?? { status: 'completed', duration: 0 }; }
  async listCalls(_q: { to: string; from: string; startedAfter: number }) { return this.listed; }
}

export class FakeClock {
  constructor(public t = Date.parse('2026-12-08T20:00:00Z')) {}
  now = () => this.t;
  advance(ms: number) { this.t += ms; }
}
