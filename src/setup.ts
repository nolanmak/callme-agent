import { existsSync, mkdirSync, writeFileSync, chmodSync, realpathSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { stringify } from 'smol-toml';
import { loadConfig, ConfigError } from './config.js';
import type { Io } from './cli.js';
import { resolvePaths } from './paths.js';
import { launchdPlist, systemdUnits, LAUNCHD_LABEL } from './units.js';
import { request } from './protocol.js';

export interface SetupSystem {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  nodePath: string;
  entryPath: string;
  env: NodeJS.ProcessEnv;
  run(cmd: string, args: string[]): Promise<{ code: number; stdout: string }>;
  which(cmd: string): Promise<string | null>;
  ask(question: string, o?: { secret?: boolean }): Promise<string>;
  verify(): Promise<{ ok: boolean; detail: string }>;
}

const E164 = /^\+[1-9]\d{7,14}$/;
export const AGENT_ALLOW = ['call', 'await', 'reply', 'end', 'result'].map((c) => `Bash(callme-agent ${c}:*)`);

/** Reads a shipped skill file; falls back to the repo copy next to this module (tests, dev checkouts). */
function readSkill(dir: string, name: string): string {
  for (const p of [join(dir, name), join(dirname(fileURLToPath(import.meta.url)), '..', 'skill', name)]) {
    try { return readFileSync(p, 'utf8'); } catch { /* try next */ }
  }
  throw new Error(`cannot find skill/${name}`);
}

export function realSystem(): SetupSystem {
  const run = (cmd: string, args: string[]) => new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile(cmd, args, { timeout: 30_000 }, (err, stdout) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout) }));
  });
  const entry = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'callme-agent.js'));
  return {
    platform: process.platform, home: homedir(), uid: process.getuid?.() ?? 0, user: userInfo().username,
    nodePath: process.execPath, entryPath: entry, env: process.env, run,
    async which(cmd) { const r = await run('/usr/bin/env', ['which', cmd]); return r.code === 0 ? r.stdout.trim() : null; },
    async ask(q) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return (await rl.question(q)).trim(); } finally { rl.close(); }
    },
    async verify() {
      try { const s = await request(resolvePaths({ env: process.env }).socket, 'operator.status', {}, { timeoutMs: 15_000 }) as { configured?: boolean }; return { ok: Boolean(s.configured), detail: JSON.stringify(s) }; }
      catch (e) { return { ok: false, detail: (e as Error).message }; }
    },
  };
}

async function askUntil(sys: SetupSystem, io: Io, q: string, ok: (v: string) => boolean, hint: string, secret = false): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const v = await sys.ask(q, { secret });
    if (ok(v)) return v;
    io.stderr(`  ${hint}\n`);
  }
  throw new Error(`no valid answer for: ${q.trim()}`);
}

async function funnelUrl(sys: SetupSystem, io: Io, port: number): Promise<string | null> {
  if (!(await sys.which('tailscale'))) { io.stderr('tailscale not found; pass --public-url or set public_url yourself\n'); return null; }
  const f = await sys.run('tailscale', ['funnel', '--bg', String(port)]);
  if (f.code !== 0) { io.stderr('tailscale funnel failed; enable Funnel for this node in the tailnet policy, then re-run setup\n'); return null; }
  const st = await sys.run('tailscale', ['status', '--json']);
  try {
    const dns = String((JSON.parse(st.stdout) as { Self?: { DNSName?: string } }).Self?.DNSName ?? '').replace(/\.$/, '');
    return dns ? `https://${dns}` : null;
  } catch { return null; }
}

/** `callme-agent setup`: config (0600), Tailscale Funnel, and the socket-activation unit. Idempotent. */
export async function runSetup(args: string[], io: Io, sys: SetupSystem = realSystem()): Promise<number> {
  const { values } = parseArgs({ args, options: { 'no-funnel': { type: 'boolean' }, 'public-url': { type: 'string' }, port: { type: 'string' }, 'install-skill': { type: 'boolean' } }, strict: true });
  const paths = resolvePaths({ platform: sys.platform, home: sys.home, env: sys.env });
  const port = values.port ? Number(values.port) : 8879;

  // 1. Config.
  if (existsSync(paths.config)) {
    try { loadConfig(paths.config); io.stdout(`config ok: ${paths.config}\n`); }
    catch (e) { io.stdout(`${(e as Error).message}\nFix ${paths.config} and re-run setup.\n`); return e instanceof ConfigError ? 10 : 70; }
    if (!values['no-funnel']) await funnelUrl(sys, io, loadConfig(paths.config).listenPort);
  } else {
    io.stdout('No config yet. Values are written to ' + paths.config + ' (mode 0600), never to the repo.\n');
    const owner = await askUntil(sys, io, 'Your phone number, E.164 (e.g. +15555550123): ', (v) => E164.test(v), 'must look like +15555550123');
    const sid = await askUntil(sys, io, 'Twilio Account SID (AC...): ', (v) => /^AC[0-9a-zA-Z]{32}$/.test(v), 'must be AC followed by 32 characters');
    const token = await askUntil(sys, io, 'Twilio Auth token: ', (v) => v.length >= 8, 'looks too short', true);
    const from = await askUntil(sys, io, 'Your voice-capable Twilio number, E.164: ', (v) => E164.test(v), 'must look like +15555550100');
    const voice = (await sys.ask('Voice layer, relay or realtime [relay]: ')) || 'relay';
    if (voice !== 'relay' && voice !== 'realtime') { io.stderr('voice must be relay or realtime\n'); return 64; }
    const keyQ = voice === 'relay' ? 'Anthropic API key: ' : 'OpenAI API key: ';
    const key = await askUntil(sys, io, keyQ, (v) => v.length >= 8, 'looks too short', true);
    const publicUrl = values['public-url'] ?? (values['no-funnel'] ? null : await funnelUrl(sys, io, port));
    if (!publicUrl) { io.stderr('No public URL. Re-run with --public-url https://your-host or enable Tailscale Funnel.\n'); return 10; }
    const doc: Record<string, unknown> = {
      owner_phone: owner, public_url: publicUrl, listen_port: port, voice,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      twilio: { account_sid: sid, auth_token: token, from_number: from },
      ...(voice === 'relay' ? { anthropic: { api_key: key } } : { openai: { api_key: key } }),
    };
    mkdirSync(dirname(paths.config), { recursive: true, mode: 0o700 });
    writeFileSync(paths.config, stringify(doc) + '\n', { mode: 0o600 });
    chmodSync(paths.config, 0o600);
    loadConfig(paths.config);
    io.stdout(`wrote ${paths.config}\n`);
  }

  // 2. Socket-activation unit, with absolute paths (D3, D12).
  const unitArgs = { node: sys.nodePath, entry: sys.entryPath, logFile: paths.logFile, home: sys.env.CALLME_AGENT_HOME };
  if (sys.platform === 'darwin') {
    const plistPath = join(sys.home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    mkdirSync(dirname(plistPath), { recursive: true });
    mkdirSync(dirname(paths.socket), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(paths.logFile), { recursive: true });
    writeFileSync(plistPath, launchdPlist({ ...unitArgs, socket: paths.socket }));
    await sys.run('launchctl', ['bootout', `gui/${sys.uid}/${LAUNCHD_LABEL}`]);
    const r = await sys.run('launchctl', ['bootstrap', `gui/${sys.uid}`, plistPath]);
    if (r.code !== 0) { io.stderr(`launchctl bootstrap failed (code ${r.code})\n`); return 70; }
    io.stdout(`installed ${plistPath}\n`);
  } else {
    const dir = join(sys.home, '.config', 'systemd', 'user');
    mkdirSync(dir, { recursive: true });
    const sock = sys.env.CALLME_AGENT_HOME ? paths.socket : '%t/callme-agent/daemon.sock';
    const u = systemdUnits({ ...unitArgs, socket: sock });
    writeFileSync(join(dir, 'callme-agent.socket'), u.socket);
    writeFileSync(join(dir, 'callme-agent.service'), u.service);
    await sys.run('systemctl', ['--user', 'daemon-reload']);
    const r = await sys.run('systemctl', ['--user', 'enable', '--now', 'callme-agent.socket']);
    if (r.code !== 0) { io.stderr(`systemctl enable failed (code ${r.code})\n`); return 70; }
    const linger = await sys.run('loginctl', ['show-user', sys.user, '-p', 'Linger']);
    if (!/Linger=yes/.test(linger.stdout)) io.stdout(`note: on a headless host run \`loginctl enable-linger ${sys.user}\` so the daemon can start without a login session\n`);
    io.stdout(`installed ${dir}/callme-agent.{socket,service}\n`);
  }

  // 3. Agent guide (D16). Claude Code reads skills; Codex and Antigravity read AGENTS.md / rules.
  const skillSrc = join(dirname(sys.entryPath), '..', 'skill');
  if (values['install-skill']) {
    const dest = join(sys.home, '.claude', 'skills', 'callme-agent', 'SKILL.md');
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readSkill(skillSrc, 'SKILL.md'));
    io.stdout(`installed the Claude Code skill at ${dest}\n`);
  }
  io.stdout(`Codex / Antigravity: add ${join(skillSrc, 'AGENTS.md')} to your AGENTS.md or rules.\n`);
  io.stdout(`Claude Code allow-list (agent commands only; never allow setup/enable/disable):\n  ${AGENT_ALLOW.join(', ')}\n`);

  // 4. Verify through the socket.
  const v = await sys.verify();
  io.stdout(v.ok ? 'daemon reachable and configured.\n' : `daemon check failed: ${v.detail}\n`);
  io.stdout('Re-run `callme-agent setup` after upgrading Node or callme-agent so the unit points at the new paths.\n');
  return v.ok ? 0 : 70;
}
