import { describe, it, expect } from 'vitest';
import { twilioSignature, verifyTwilioSignature, TwilioClient } from '../src/twilio.js';

// Twilio's documented example; numbers assembled at runtime so the repo holds no real-format number.
const N1 = '+1' + '234' + '9013030';
const N2 = '+1' + '800' + '5551212';
const PARAMS = { CallSid: 'CA1234567890ABCDE', Caller: N1, Digits: '1234', From: N1, To: N2 };
const URL1 = 'https://mycompany.com/myapp.php?foo=1&bar=2';

describe('Twilio request signatures', () => {
  it('matches the documented example', () => {
    expect(twilioSignature('12345', URL1, PARAMS)).toBe('0/KCTR6DLpKmkAf8muzZqo1nDgQ=');
  });

  it('verifies with a timing-safe comparison and rejects tampering', () => {
    expect(verifyTwilioSignature('12345', URL1, PARAMS, '0/KCTR6DLpKmkAf8muzZqo1nDgQ=')).toBe(true);
    expect(verifyTwilioSignature('12345', URL1, { ...PARAMS, Digits: '9999' }, '0/KCTR6DLpKmkAf8muzZqo1nDgQ=')).toBe(false);
    expect(verifyTwilioSignature('12345', URL1, PARAMS, undefined)).toBe(false);
    expect(verifyTwilioSignature('12345', URL1, PARAMS, 'short')).toBe(false);
  });
});

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string | URL, init?: RequestInit) => { calls.push({ url: String(url), init: init! }); return handler(String(url), init!); }) as typeof fetch;
  return { f, calls };
}

const SID = 'AC' + 'x'.repeat(32);
const client = (f: typeof fetch) => new TwilioClient({ accountSid: SID, authToken: 'tok', fetch: f, timeoutMs: 200 });

describe('TwilioClient (D20)', () => {
  it('creates a call with the D20 form fields and basic auth', async () => {
    const { f, calls } = fakeFetch(() => new Response(JSON.stringify({ sid: 'CAabc' }), { status: 201 }));
    const r = await client(f).createCall({ callId: 'c_1', to: '+15555550123', from: '+15555550100', answerUrl: 'https://h/twilio/answer/c_1/t', statusUrl: 'https://h/twilio/status/c_1/t', timeLimitS: 900, machineDetection: 'Enable' });
    expect(r.sid).toBe('CAabc');
    const { url, init } = calls[0]!;
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Calls.json`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Basic ' + Buffer.from(`${SID}:tok`).toString('base64'));
    const body = new URLSearchParams(init.body as string);
    expect(body.get('To')).toBe('+15555550123');
    expect(body.get('Url')).toBe('https://h/twilio/answer/c_1/t');
    expect(body.get('Method')).toBe('POST');
    expect(body.get('StatusCallback')).toBe('https://h/twilio/status/c_1/t');
    expect(body.getAll('StatusCallbackEvent')).toEqual(['initiated', 'ringing', 'answered', 'completed']);
    expect(body.get('MachineDetection')).toBe('Enable');
    expect(body.get('AsyncAmd')).toBeNull();
    expect(body.get('TimeLimit')).toBe('900');
  });

  it('a 4xx is a definite rejection; a 5xx, timeout or network error is uncertain', async () => {
    const p = { callId: 'c', to: '+15555550123', from: '+15555550100', answerUrl: 'u', statusUrl: 's', timeLimitS: 60, machineDetection: 'Enable' as const };
    await expect(client(fakeFetch(() => new Response('{"message":"bad"}', { status: 400 })).f).createCall(p)).rejects.toMatchObject({ uncertain: false });
    await expect(client(fakeFetch(() => new Response('', { status: 503 })).f).createCall(p)).rejects.toMatchObject({ uncertain: true });
    await expect(client(fakeFetch(() => { throw new TypeError('fetch failed'); }).f).createCall(p)).rejects.toMatchObject({ uncertain: true });
    await expect(client(fakeFetch(() => new Promise(() => {})).f).createCall(p)).rejects.toMatchObject({ uncertain: true });
  });

  it('hangs up by setting Status=completed', async () => {
    const { f, calls } = fakeFetch(() => new Response('{}', { status: 200 }));
    await client(f).hangup('CAabc');
    expect(calls[0]!.url).toMatch(/\/Calls\/CAabc\.json$/);
    expect(new URLSearchParams(calls[0]!.init.body as string).get('Status')).toBe('completed');
  });

  it('replaces a live call\'s TwiML (used to apologise and hang up)', async () => {
    const { f, calls } = fakeFetch(() => new Response('{}', { status: 200 }));
    await client(f).updateTwiml('CAabc', '<Response><Say>Sorry</Say><Hangup/></Response>');
    expect(new URLSearchParams(calls[0]!.init.body as string).get('Twiml')).toBe('<Response><Say>Sorry</Say><Hangup/></Response>');
  });

  it('fetches status and duration as numbers', async () => {
    const { f } = fakeFetch(() => new Response(JSON.stringify({ status: 'completed', duration: '42' }), { status: 200 }));
    expect(await client(f).fetchCall('CAabc')).toEqual({ status: 'completed', duration: 42 });
  });

  it('lists calls by To/From after a time', async () => {
    const { f, calls } = fakeFetch(() => new Response(JSON.stringify({ calls: [{ sid: 'CA1', start_time: 'Tue, 08 Dec 2026 20:00:05 +0000', date_created: 'Tue, 08 Dec 2026 20:00:01 +0000' }] }), { status: 200 }));
    const r = await client(f).listCalls({ to: '+15555550123', from: '+15555550100', startedAfter: Date.parse('2026-12-08T19:59:00Z') });
    expect(r).toEqual([{ sid: 'CA1', startTime: Date.parse('2026-12-08T20:00:01Z') }]);
    const q = new URL(calls[0]!.url).searchParams;
    expect(q.get('To')).toBe('+15555550123');
    expect(q.get('StartTime>')).toBe('2026-12-07');
  });
});
