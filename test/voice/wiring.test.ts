import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import WebSocket from 'ws';
import { buildDaemon, type BuiltDaemon } from '../../src/main.js';
import { resolvePaths } from '../../src/paths.js';
import { makeVoice } from '../../src/voice/index.js';
import { twilioSignature } from '../../src/twilio.js';
import { loadConfig } from '../../src/config.js';
import type { ChatLlm } from '../../src/voice/llm.js';
import { FakeTelephony } from '../helpers/fakes.js';
import { tempDir, writeConfig } from '../helpers/tmp.js';

let built: BuiltDaemon | null = null;
afterEach(async () => { await built?.stop(); built = null; delete process.env.CALLME_AGENT_HOME; });

const echoLlm: ChatLlm = { async turn(_i, _h, o) { o.onText('Hello owner.'); return { assistantContent: [{ type: 'text', text: 'Hello owner.' }], text: 'Hello owner.', toolUses: [] }; } };

async function start() {
  const home = tempDir();
  process.env.CALLME_AGENT_HOME = home;
  writeConfig(home);
  const paths = resolvePaths();
  const tel = new FakeTelephony();
  built = await buildDaemon({ paths, listen: { path: paths.socket }, telephony: () => tel, httpPort: 0, logSink: () => {},
    voice: (deps) => makeVoice({ ...deps, llm: () => echoLlm }) });
  const { call_id } = await built.svc.call({ request_id: 'r', reason: 'R', brief: 'b', questions: [] });
  const port = (built as unknown as { httpPort(): number }).httpPort();
  return { home, call_id, port, cfg: loadConfig(paths.config), store: built.store };
}

describe('voice wiring (D4, D5)', () => {
  it('a human answer returns ConversationRelay TwiML pointing at the call token URL', async () => {
    const { call_id, port, cfg, store } = await start();
    const call = store.getCall(call_id)!;
    const path = `/twilio/answer/${call_id}/${call.token}`;
    const params = { AnsweredBy: 'human', CallSid: call.sid! };
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: new URLSearchParams(params).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(cfg.twilio.authToken, cfg.publicUrl + path, params) } });
    const xml = await res.text();
    expect(xml).toContain('<ConversationRelay');
    expect(xml).toContain(`wss://example.ts.net/twilio/relay/${call_id}/${call.token}`);
  });

  it('a relay websocket with the right token on an answered call runs a session', async () => {
    const { call_id, port, store } = await start();
    store.setState(call_id, 'in_progress', { answeredAt: Date.now() });
    const call = store.getCall(call_id)!;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/twilio/relay/${call_id}/${call.token}`);
    const got: Array<Record<string, unknown>> = [];
    ws.on('message', (m) => got.push(JSON.parse(String(m))));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'setup', callSid: call.sid }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'hello?', last: true }));
    await new Promise((r) => setTimeout(r, 100));
    expect(got.filter((m) => m.type === 'text').map((m) => m.token).join('')).toContain('Hello owner.');
    ws.close();
  });

  it('a relay websocket with a wrong token, or before the call is answered, is refused', async () => {
    const { call_id, port, store } = await start();
    const call = store.getCall(call_id)!;
    const early = new WebSocket(`ws://127.0.0.1:${port}/twilio/relay/${call_id}/${call.token}`);
    await expect(new Promise((res, rej) => { early.on('open', res); early.on('error', rej); })).rejects.toThrow(/403/);
    store.setState(call_id, 'in_progress', { answeredAt: Date.now() });
    const wrong = new WebSocket(`ws://127.0.0.1:${port}/twilio/relay/${call_id}/${'0'.repeat(32)}`);
    await expect(new Promise((res, rej) => { wrong.on('open', res); wrong.on('error', rej); })).rejects.toThrow(/403/);
  });

  it('a websocket upgrade with a signature header that matches neither URL form is refused (T11)', async () => {
    const { call_id, port, store } = await start();
    store.setState(call_id, 'in_progress', { answeredAt: Date.now() });
    const call = store.getCall(call_id)!;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/twilio/relay/${call_id}/${call.token}`, { headers: { 'x-twilio-signature': 'bogus' } });
    await expect(new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); })).rejects.toThrow(/403/);
  });
});

describe('realtime wiring', () => {
  it('voice = "realtime" answers with Media Streams TwiML on the stream URL', async () => {
    const home = tempDir();
    process.env.CALLME_AGENT_HOME = home;
    const { VALID_TOML } = await import('../helpers/tmp.js');
    writeConfig(home, VALID_TOML.replace('voice = "relay"', 'voice = "realtime"') + '\n[openai]\napi_key = "fake_openai_key"\n');
    const paths = resolvePaths();
    built = await buildDaemon({ paths, listen: { path: paths.socket }, telephony: () => new FakeTelephony(), httpPort: 0, logSink: () => {} });
    const { call_id } = await built.svc.call({ request_id: 'r', reason: 'R', brief: 'b', questions: [] });
    const call = built.store.getCall(call_id)!;
    const cfg = loadConfig(paths.config);
    const path = `/twilio/answer/${call_id}/${call.token}`;
    const params = { AnsweredBy: 'human' };
    const res = await fetch(`http://127.0.0.1:${built.httpPort()}${path}`, { method: 'POST', body: new URLSearchParams(params).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(cfg.twilio.authToken, cfg.publicUrl + path, params) } });
    const xml = await res.text();
    expect(xml).toContain(`<Stream url="wss://example.ts.net/twilio/stream/${call_id}/${call.token}"`);
    expect(cfg.openai.model).toBe('gpt-realtime-2.1');
  });
});
