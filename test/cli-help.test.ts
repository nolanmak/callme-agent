import { describe, it, expect } from 'vitest';
import { runCli } from '../src/cli.js';

const COMMANDS = ['call', 'await', 'reply', 'end', 'result', 'mcp', 'daemon', 'setup', 'disable', 'enable', 'status'];

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) } };
}

describe('callme-agent --help', () => {
  it('lists every command from D13', async () => {
    const c = capture();
    const code = await runCli(['--help'], c.io);
    expect(code).toBe(0);
    const text = c.out.join('');
    for (const cmd of COMMANDS) expect(text).toMatch(new RegExp(`^  ${cmd}\\b`, 'm'));
  });

  it('rejects an unknown command with a usage error on stderr and exit 64', async () => {
    const c = capture();
    const code = await runCli(['bogus'], c.io);
    expect(code).toBe(64);
    expect(c.err.join('')).toMatch(/unknown command: bogus/);
  });
});
