import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { statSync, readFileSync, existsSync } from 'node:fs';
import { runSetup, type SetupSystem } from '../src/setup.js';
import { loadConfig } from '../src/config.js';
import { tempDir, writeConfig } from './helpers/tmp.js';

function fakeSys(platform: 'darwin' | 'linux', home: string, answers: Record<string, string> = {}) {
  const cmds: string[][] = [];
  const sys: SetupSystem = {
    platform, home, uid: 501, user: 'u',
    nodePath: '/opt/node/bin/node', entryPath: '/opt/lib/callme-agent/bin/callme-agent.js',
    env: { CALLME_AGENT_HOME: join(home, 'cma') },
    async run(cmd, args) {
      cmds.push([cmd, ...args]);
      if (cmd === 'tailscale' && args[0] === 'status') return { code: 0, stdout: JSON.stringify({ Self: { DNSName: 'box.tail1234.ts.net.' } }) };
      if (cmd === 'loginctl') return { code: 0, stdout: 'Linger=no\n' };
      return { code: 0, stdout: '' };
    },
    async which(cmd) { return cmd === 'tailscale' ? '/usr/bin/tailscale' : null; },
    async ask(q) { const k = Object.keys(answers).find((a) => q.includes(a)); return k ? answers[k]! : ''; },
    async verify() { return { ok: true, detail: 'daemon running' }; },
  };
  return { sys, cmds };
}

const ANSWERS = {
  'Your phone number': '+15555550123',
  'Account SID': 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  'Auth token': 'fake_token',
  'Twilio number': '+15555550100',
  'Voice layer': 'relay',
  'Anthropic API key': 'fake_anthropic',
};

const io = () => { const out: string[] = []; return { out, io: { stdout: (s: string) => out.push(s), stderr: (s: string) => out.push(s), isTTY: true } }; };

describe('setup (D3, D5, D10, D12)', () => {
  it('on macOS: writes a 0600 config from answers, starts Funnel, and installs the launchd agent with absolute paths', async () => {
    const home = tempDir();
    const { sys, cmds } = fakeSys('darwin', home, ANSWERS);
    const { io: o } = io();
    expect(await runSetup([], o, sys)).toBe(0);
    const cfgPath = join(home, 'cma', 'config.toml');
    expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    const cfg = loadConfig(cfgPath);
    expect(cfg.publicUrl).toBe('https://box.tail1234.ts.net');
    expect(cfg.ownerPhone).toBe('+15555550123');
    expect(cmds).toContainEqual(['tailscale', 'funnel', '--bg', '8879']);
    const plist = readFileSync(join(home, 'Library', 'LaunchAgents', 'dev.callme-agent.daemon.plist'), 'utf8');
    expect(plist).toContain('<string>/opt/node/bin/node</string>');
    expect(plist).toContain('<string>/opt/lib/callme-agent/bin/callme-agent.js</string>');
    expect(cmds).toContainEqual(['launchctl', 'bootstrap', 'gui/501', join(home, 'Library', 'LaunchAgents', 'dev.callme-agent.daemon.plist')]);
  });

  it('on Linux: installs the systemd user socket and reports missing linger', async () => {
    const home = tempDir();
    const { sys, cmds } = fakeSys('linux', home, ANSWERS);
    const { io: o, out } = io();
    expect(await runSetup([], o, sys)).toBe(0);
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'callme-agent.socket'))).toBe(true);
    expect(readFileSync(join(home, '.config', 'systemd', 'user', 'callme-agent.service'), 'utf8')).toContain('ExecStart=/opt/node/bin/node /opt/lib/callme-agent/bin/callme-agent.js daemon');
    expect(cmds).toContainEqual(['systemctl', '--user', 'enable', '--now', 'callme-agent.socket']);
    expect(out.join('')).toMatch(/loginctl enable-linger/);
  });

  it('keeps an existing valid config untouched and does not prompt', async () => {
    const home = tempDir();
    const { sys } = fakeSys('darwin', home);
    const p = writeConfig(join(home, 'cma'));
    const before = readFileSync(p, 'utf8');
    let asked = 0;
    sys.ask = async () => { asked += 1; return ''; };
    expect(await runSetup(['--no-funnel'], io().io, sys)).toBe(0);
    expect(readFileSync(p, 'utf8')).toBe(before);
    expect(asked).toBe(0);
  });

  it('stops on an existing invalid config instead of overwriting it', async () => {
    const home = tempDir();
    const { sys } = fakeSys('darwin', home);
    writeConfig(join(home, 'cma'), 'voice = "relay"\n');
    const { io: o, out } = io();
    expect(await runSetup([], o, sys)).toBe(10);
    expect(out.join('')).toMatch(/missing required config/);
  });

  it('rejects a phone number that is not E.164 and asks again', async () => {
    const home = tempDir();
    const tries: string[] = ['555-0123', '+15555550123'];
    const { sys } = fakeSys('darwin', home, { ...ANSWERS });
    const orig = sys.ask;
    sys.ask = async (q, o) => (q.includes('Your phone number') ? tries.shift()! : orig(q, o));
    expect(await runSetup(['--no-funnel', '--public-url', 'https://box.tail1234.ts.net'], io().io, sys)).toBe(0);
    expect(tries).toEqual([]);
  });

  it('--install-skill copies SKILL.md into ~/.claude/skills and prints the allow-list and AGENTS.md hint', async () => {
    const home = tempDir();
    const { sys } = fakeSys('darwin', home);
    writeConfig(join(home, 'cma'));
    const { io: o, out } = io();
    expect(await runSetup(['--no-funnel', '--install-skill'], o, sys)).toBe(0);
    const installed = readFileSync(join(home, '.claude', 'skills', 'callme-agent', 'SKILL.md'), 'utf8');
    expect(installed).toMatch(/^---\nname: callme-agent/);
    const text = out.join('');
    expect(text).toContain('Bash(callme-agent call:*)');
    expect(text).not.toContain('Bash(callme-agent:*)');
    expect(text).toMatch(/AGENTS\.md/);
  });
});
