import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { resolvePaths } from '../src/paths.js';
import { launchdPlist, systemdUnits } from '../src/units.js';
import { startDaemon, activatedListenSpec } from '../src/daemon.js';
import { request } from '../src/protocol.js';
import { tempDir } from './helpers/tmp.js';

describe('paths (D10, D18)', () => {
  it('uses the platform defaults', () => {
    const mac = resolvePaths({ platform: 'darwin', home: '/Users/u', env: {} });
    expect(mac.socket).toBe('/Users/u/Library/Application Support/callme-agent/daemon.sock');
    expect(mac.config).toBe('/Users/u/.config/callme-agent/config.toml');
    const linux = resolvePaths({ platform: 'linux', home: '/home/u', env: { XDG_RUNTIME_DIR: '/run/user/1000' } });
    expect(linux.socket).toBe('/run/user/1000/callme-agent/daemon.sock');
    expect(linux.db).toBe('/home/u/.local/state/callme-agent/calls.db');
  });

  it('CALLME_AGENT_HOME relocates everything (tests, multiple installs)', () => {
    const p = resolvePaths({ platform: 'darwin', home: '/Users/u', env: { CALLME_AGENT_HOME: '/tmp/x' } });
    expect(p).toMatchObject({ config: '/tmp/x/config.toml', db: '/tmp/x/state/calls.db', socket: '/tmp/x/run/daemon.sock' });
  });
});

describe('unit files (D3)', () => {
  const args = { node: '/opt/node/bin/node', entry: '/opt/lib/callme-agent/bin/callme-agent.js', socket: '/Users/u/Library/Application Support/callme-agent/daemon.sock', logFile: '/Users/u/Library/Logs/callme-agent.log', home: undefined };

  it('launchd: inetd-compatible socket activation with absolute paths and a 0600 socket', () => {
    const p = launchdPlist(args);
    expect(p).toContain('<string>/opt/node/bin/node</string>');
    expect(p).toContain('<string>/opt/lib/callme-agent/bin/callme-agent.js</string>');
    expect(p).toMatch(/<string>daemon<\/string>\s*<string>--fd<\/string>\s*<string>0<\/string>/);
    expect(p).toMatch(/<key>inetdCompatibility<\/key>\s*<dict>\s*<key>Wait<\/key>\s*<true\/>/);
    expect(p).toContain('<key>SockPathName</key><string>/Users/u/Library/Application Support/callme-agent/daemon.sock</string>');
    expect(p).toContain('<key>SockPathMode</key><integer>384</integer>');
    expect(p).not.toContain('KeepAlive');
  });

  it('launchd: escapes XML special characters in paths', () => {
    expect(launchdPlist({ ...args, entry: '/a&b/<x>.js' })).toContain('/a&amp;b/&lt;x&gt;.js');
  });

  it('systemd: a .socket with Accept=no and a .service running the absolute entry', () => {
    const u = systemdUnits({ ...args, socket: '%t/callme-agent/daemon.sock' });
    expect(u.socket).toContain('ListenStream=%t/callme-agent/daemon.sock');
    expect(u.socket).toContain('SocketMode=0600');
    expect(u.socket).toContain('Accept=no');
    expect(u.service).toContain('ExecStart=/opt/node/bin/node /opt/lib/callme-agent/bin/callme-agent.js daemon');
    expect(u.service).not.toContain('Restart=always');
  });
});

describe('daemon lifecycle (D3)', () => {
  it('runs reconciliation before it starts serving the socket', async () => {
    const dir = tempDir();
    const socket = join(dir, 'd.sock');
    const order: string[] = [];
    const d = startDaemon({
      listen: { path: socket }, idleMs: 60_000,
      reconcile: async () => { order.push('reconcile:start'); await new Promise((r) => setTimeout(r, 80)); order.push('reconcile:end'); },
      handle: async (op) => { order.push(`handle:${op}`); return 'ok'; },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(socket)).toBe(false);
    await d.ready;
    expect(await request(socket, 'ping', {})).toBe('ok');
    expect(order).toEqual(['reconcile:start', 'reconcile:end', 'handle:ping']);
    await d.stop();
  });

  it('exits after the idle window when no call is active', async () => {
    const socket = join(tempDir(), 'd.sock');
    const d = startDaemon({ listen: { path: socket }, idleMs: 100, reconcile: async () => {}, handle: async () => 'ok', hasActiveCall: () => false });
    await d.ready;
    const t = Date.now();
    await d.exited;
    expect(Date.now() - t).toBeGreaterThanOrEqual(90);
  });

  it('activity and an active call postpone the idle exit', async () => {
    const socket = join(tempDir(), 'd.sock');
    let active = true;
    const d = startDaemon({ listen: { path: socket }, idleMs: 80, reconcile: async () => {}, handle: async () => 'ok', hasActiveCall: () => active });
    await d.ready;
    await new Promise((r) => setTimeout(r, 200));
    let exited = false;
    void d.exited.then(() => { exited = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(exited).toBe(false);
    active = false;
    await d.exited;
  });
});

describe('activatedListenSpec', () => {
  it('prefers --fd, then systemd LISTEN_FDS for this pid, then the socket path', () => {
    expect(activatedListenSpec(['--fd', '0'], {}, '/s')).toEqual({ fd: 0 });
    expect(activatedListenSpec([], { LISTEN_FDS: '1', LISTEN_PID: '42' }, '/s', 42)).toEqual({ fd: 3 });
    expect(activatedListenSpec([], { LISTEN_FDS: '1', LISTEN_PID: '7' }, '/s', 42)).toEqual({ path: '/s' });
    expect(activatedListenSpec([], {}, '/s')).toEqual({ path: '/s' });
  });
});
