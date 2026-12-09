import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { runCli } from '../src/cli.js';
import { buildDaemon, type BuiltDaemon } from '../src/main.js';
import { resolvePaths } from '../src/paths.js';
import { FakeTelephony } from './helpers/fakes.js';
import { tempDir, writeConfig } from './helpers/tmp.js';

let home: string; let daemon: BuiltDaemon; let tel: FakeTelephony;
const prevHome = process.env.CALLME_AGENT_HOME;

beforeEach(async () => {
  home = tempDir();
  process.env.CALLME_AGENT_HOME = home;
  writeConfig(home);
  tel = new FakeTelephony();
  daemon = await buildDaemon({ paths: resolvePaths(), listen: { path: resolvePaths().socket }, telephony: () => tel, httpPort: 0, idleMs: 60_000, logSink: () => {} });
});
afterEach(async () => { await daemon.stop(); if (prevHome === undefined) delete process.env.CALLME_AGENT_HOME; else process.env.CALLME_AGENT_HOME = prevHome; });

async function cli(args: string[], o: { tty?: boolean; stdin?: string } = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await runCli(args, { stdout: (s) => out.push(s), stderr: (s) => err.push(s), isTTY: o.tty ?? false, readStdin: async () => o.stdin ?? '' });
  const text = out.join('');
  return { code, json: text ? JSON.parse(text) : undefined, stderr: err.join('') };
}

describe('CLI agent commands (D16)', () => {
  it('call → await → end → result round trip, JSON on stdout, exit 0', async () => {
    const brief = join(home, 'brief.md');
    writeFileSync(brief, 'We are about to deploy v2.');
    const c = await cli(['call', '--reason', 'Deploy check', '--brief-file', brief, '--question', 'Ship it?']);
    expect(c.code).toBe(0);
    expect(c.json).toMatchObject({ call_id: expect.stringMatching(/^c_/), state: 'dialing' });
    const a = await cli(['await', c.json.call_id, '--wait', '1']);
    expect(a.json.events.map((e: { type: string }) => e.type)).toEqual(['dialing']);
    expect((await cli(['end', c.json.call_id])).json).toEqual({ state: 'ended' });
    const r = await cli(['result', c.json.call_id]);
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ state: 'ended', outcome: 'canceled', answers: [{ index: 0, question: 'Ship it?', answer: null }] });
  });

  it('reads the brief from stdin with --brief -', async () => {
    const c = await cli(['call', '--reason', 'R', '--brief', '-'], { stdin: 'from stdin' });
    expect(c.code).toBe(0);
    expect(tel.creates).toHaveLength(1);
  });

  it('derives a deterministic request_id, so a retried identical command does not dial again', async () => {
    const a = await cli(['call', '--reason', 'R', '--brief', '-', '--question', 'Q'], { stdin: 'b' });
    const b = await cli(['call', '--reason', 'R', '--brief', '-', '--question', 'Q'], { stdin: 'b' });
    expect(b.json.call_id).toBe(a.json.call_id);
    expect(tel.creates).toHaveLength(1);
  });

  it('errors are JSON on stdout with the D16 exit code', async () => {
    await cli(['call', '--reason', 'R', '--brief', '-'], { stdin: 'b' });
    const busy = await cli(['call', '--reason', 'Other', '--brief', '-', '--request-id', 'x2'], { stdin: 'b' });
    expect(busy.code).toBe(13);
    expect(busy.json).toMatchObject({ error: 'call_in_progress' });
    const unknown = await cli(['result', 'c_00000000000000000000000000']);
    expect(unknown.code).toBe(21);
    expect(unknown.json.error).toBe('unknown_call');
  });

  it('usage errors exit 64', async () => {
    expect((await cli(['call', '--brief', '-'], { stdin: 'b' })).code).toBe(64); // no --reason
    expect((await cli(['await'])).code).toBe(64);
    expect((await cli(['call', '--reason', 'R', '--brief-file', '/nonexistent'])).code).toBe(64);
  });

  it('daemon_unreachable exits 20 when nothing listens', async () => {
    await daemon.stop();
    const r = await cli(['result', 'c_00000000000000000000000000']);
    expect(r.code).toBe(20);
    expect(r.json.error).toBe('daemon_unreachable');
  });
});

describe('operator commands (D13, R1)', () => {
  it('disable and enable refuse without a TTY', async () => {
    const r = await cli(['disable']);
    expect(r.code).toBe(64);
    expect(r.stderr).toMatch(/interactive terminal/);
  });

  it('disable refuses new calls and hangs up a live call; enable allows them again', async () => {
    const c = await cli(['call', '--reason', 'R', '--brief', '-'], { stdin: 'b' });
    expect((await cli(['disable'], { tty: true })).code).toBe(0);
    expect((await cli(['result', c.json.call_id])).json.state).toBe('ended');
    expect(tel.hangups).toHaveLength(1);
    expect((await cli(['call', '--reason', 'R2', '--brief', '-'], { stdin: 'b' })).code).toBe(11);
    expect((await cli(['enable'], { tty: true })).code).toBe(0);
    expect((await cli(['call', '--reason', 'R3', '--brief', '-'], { stdin: 'b' })).code).toBe(0);
  });

  it('status reports config, limits and the active call without content or numbers', async () => {
    await cli(['call', '--reason', 'secret reason', '--brief', '-'], { stdin: 'secret brief' });
    const s = await cli(['status']);
    expect(s.code).toBe(0);
    expect(s.json).toMatchObject({ daemon: 'running', configured: true, enabled: true, voice: 'relay', active_call: { state: 'dialing' } });
    expect(s.json.limits).toMatchObject({ dials_last_10_min: 1, dials_today: 1 });
    const text = JSON.stringify(s.json);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('5555550123');
  });
});
