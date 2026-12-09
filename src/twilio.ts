import { createHmac, timingSafeEqual } from 'node:crypto';
import type { CreateCallParams, RemoteCall, Telephony } from './telephony.js';

/** Twilio's X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + sorted(key+value)...)). */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilioSignature(authToken: string, url: string, params: Record<string, string>, header: string | undefined): boolean {
  if (!header) return false;
  const want = Buffer.from(twilioSignature(authToken, url, params));
  const got = Buffer.from(header);
  return want.length === got.length && timingSafeEqual(want, got);
}

class TwilioError extends Error {
  constructor(message: string, readonly uncertain: boolean, readonly status?: number) { super(message); this.name = 'TwilioError'; }
}

export interface TwilioClientOptions { accountSid: string; authToken: string; fetch?: typeof fetch; timeoutMs?: number }

/** Minimal Twilio REST client over fetch (D12: no vendor SDK). */
export class TwilioClient implements Telephony {
  private readonly base: string;
  private readonly auth: string;
  private readonly f: typeof fetch;
  private readonly timeoutMs: number;

  constructor(o: TwilioClientOptions) {
    this.base = `https://api.twilio.com/2010-04-01/Accounts/${o.accountSid}`;
    this.auth = 'Basic ' + Buffer.from(`${o.accountSid}:${o.authToken}`).toString('base64');
    this.f = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  private async req(method: 'GET' | 'POST', path: string, body?: URLSearchParams): Promise<Record<string, unknown>> {
    const ctl = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => { ctl.abort(); rej(new TwilioError('Twilio request timed out', true)); }, this.timeoutMs); });
    try {
      const res = await Promise.race([
        this.f(this.base + path, {
          method, signal: ctl.signal,
          headers: { Authorization: this.auth, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
          ...(body ? { body: body.toString() } : {}),
        }),
        timeout,
      ]);
      const text = await res.text();
      if (res.status >= 500) throw new TwilioError(`Twilio ${res.status}`, true, res.status);
      if (res.status >= 400) {
        let msg = '';
        try { msg = String((JSON.parse(text) as { message?: string }).message ?? ''); } catch { /* not json */ }
        throw new TwilioError(`Twilio ${res.status}: ${msg}`.trim(), false, res.status);
      }
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch (e) {
      if (e instanceof TwilioError) throw e;
      throw new TwilioError(`Twilio request failed: ${(e as Error).message}`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  async createCall(p: CreateCallParams): Promise<{ sid: string }> {
    const body = new URLSearchParams({
      To: p.to, From: p.from, Url: p.answerUrl, Method: 'POST',
      StatusCallback: p.statusUrl, StatusCallbackMethod: 'POST',
      MachineDetection: p.machineDetection, TimeLimit: String(p.timeLimitS),
    });
    for (const e of ['initiated', 'ringing', 'answered', 'completed']) body.append('StatusCallbackEvent', e);
    const r = await this.req('POST', '/Calls.json', body);
    if (typeof r.sid !== 'string') throw new TwilioError('Twilio returned no call sid', true);
    return { sid: r.sid };
  }

  async hangup(sid: string): Promise<void> {
    await this.req('POST', `/Calls/${encodeURIComponent(sid)}.json`, new URLSearchParams({ Status: 'completed' }));
  }

  async updateTwiml(sid: string, twiml: string): Promise<void> {
    await this.req('POST', `/Calls/${encodeURIComponent(sid)}.json`, new URLSearchParams({ Twiml: twiml }));
  }

  async fetchCall(sid: string): Promise<RemoteCall> {
    const r = await this.req('GET', `/Calls/${encodeURIComponent(sid)}.json`);
    const d = r.duration === null || r.duration === undefined ? null : Number(r.duration);
    return { status: String(r.status), duration: d !== null && Number.isFinite(d) ? d : null };
  }

  async listCalls(q: { to: string; from: string; startedAfter: number }): Promise<Array<{ sid: string; startTime: number }>> {
    const day = new Date(q.startedAfter - 86400_000).toISOString().slice(0, 10);
    const qs = new URLSearchParams({ To: q.to, From: q.from, 'StartTime>': day, PageSize: '50' });
    const r = await this.req('GET', `/Calls.json?${qs.toString()}`);
    const calls = Array.isArray(r.calls) ? (r.calls as Array<Record<string, unknown>>) : [];
    return calls
      .map((c) => ({ sid: String(c.sid), startTime: Date.parse(String(c.date_created ?? c.start_time)) }))
      .filter((c) => Number.isFinite(c.startTime) && c.startTime >= q.startedAfter);
  }
}
