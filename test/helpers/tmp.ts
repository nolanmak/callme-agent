import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'cma-'));
  dirs.push(d);
  return d;
}

export const VALID_TOML = `
owner_phone = "+15555550123"
public_url = "https://example.ts.net"
voice = "relay"
timezone = "America/New_York"

[twilio]
account_sid = "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
auth_token = "fake_token_for_tests"
from_number = "+15555550100"

[anthropic]
api_key = "fake_anthropic_key"
`;

export function writeConfig(dir: string, body = VALID_TOML, mode = 0o600): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'config.toml');
  writeFileSync(p, body);
  chmodSync(p, mode);
  return p;
}
