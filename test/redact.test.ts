import { describe, it, expect } from 'vitest';
import { redact, createLogger } from '../src/redact.js';

// Built at runtime so the repo never holds a real-format SID (D17).
const HEX32 = '0123456789abcdef'.repeat(2);
const CALL_SID = 'CA' + HEX32;
const ACCT_SID = 'A' + 'C' + HEX32;

describe('redact (D17)', () => {
  it('masks E.164 numbers to the last two digits', () => {
    expect(redact('dialing +15555550123 now')).toBe('dialing +•••••••••23 now');
  });

  it('drops Twilio SIDs', () => {
    expect(redact(`call ${CALL_SID} ok`)).toBe('call CA[sid] ok');
    expect(redact(`acct ${ACCT_SID}`)).toBe('acct AC[sid]');
  });

  it('drops registered secret values wherever they appear', () => {
    expect(redact('auth=hunter2hunter2 failed', ['hunter2hunter2'])).toBe('auth=[secret] failed');
  });

  it('drops content fields from structured objects, recursively', () => {
    const out = redact({ call_id: 'c_1', brief: 'private', nested: { text: 'hi', transcript: [1], summary: 's', ok: 1 } });
    expect(out).toEqual({ call_id: 'c_1', brief: '[content]', nested: { text: '[content]', transcript: '[content]', summary: '[content]', ok: 1 } });
  });

  it('every logger path emits nothing that survives redaction', () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l), ['tok_secret_123']);
    const leak = { to: '+15555550199', sid: CALL_SID, brief: 'the brief', token: 'tok_secret_123' };
    log.info('dial', leak);
    log.warn('warn +15555550199 tok_secret_123');
    log.error('err', new Error(`Twilio said +15555550199 ${CALL_SID} tok_secret_123`));
    const all = lines.join('\n');
    for (const bad of ['5555550199', '0123456789abcdef', 'the brief', 'tok_secret_123']) expect(all).not.toContain(bad);
    expect(lines).toHaveLength(3);
  });
});
