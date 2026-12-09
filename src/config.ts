import { readFileSync, statSync } from 'node:fs';
import { parse } from 'smol-toml';
import { ApiError } from './errors.js';

export interface QuietHours { start: number; end: number } // minutes after local midnight

export interface Config {
  ownerPhone: string;
  publicUrl: string;
  listenPort: number;
  voice: 'relay' | 'realtime';
  timezone: string;
  twilio: { accountSid: string; authToken: string; fromNumber: string };
  anthropic: { apiKey: string; model: string };
  openai: { apiKey: string; model: string };
  limits: { dialsPer10Min: number; dailyDials: number; dailyMinutes: number; maxCallMinutes: number; quietHours: QuietHours | null };
}

export class ConfigError extends ApiError {
  constructor(message: string) { super('not_configured', message); }
}

const E164 = /^\+[1-9]\d{7,14}$/;

type Table = Record<string, unknown>;
const table = (v: unknown): Table => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Table) : {});
const str = (t: Table, k: string): string | undefined => (typeof t[k] === 'string' && t[k] !== '' ? (t[k] as string) : undefined);
const num = (t: Table, k: string, dflt: number): number => (typeof t[k] === 'number' ? (t[k] as number) : dflt);

function parseQuietHours(v: unknown): QuietHours | null {
  if (v === undefined) return null;
  const m = typeof v === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(v) : null;
  if (!m) throw new ConfigError('limits.quiet_hours must look like "22:00-08:00"');
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (start === end) throw new ConfigError('limits.quiet_hours start and end must differ');
  return { start, end };
}

function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Loads and validates config.toml (D10). Throws ConfigError (code not_configured). Never echoes values. */
export function loadConfig(path: string): Config {
  let st;
  try { st = statSync(path); } catch { throw new ConfigError(`config file not found: ${path} (run callme-agent setup)`); }
  if ((st.mode & 0o077) !== 0) throw new ConfigError(`${path} must not be readable by group or other (chmod 600)`);
  let raw: Table;
  try { raw = parse(readFileSync(path, 'utf8')) as Table; } catch (e) { throw new ConfigError(`config.toml is not valid TOML: ${(e as Error).message.split('\n')[0]}`); }

  const tw = table(raw.twilio), an = table(raw.anthropic), oa = table(raw.openai), li = table(raw.limits);
  const voice = (str(raw, 'voice') ?? 'relay');
  if (voice !== 'relay' && voice !== 'realtime') throw new ConfigError('voice must be "relay" or "realtime"');

  const required: Array<[string, string | undefined]> = [
    ['owner_phone', str(raw, 'owner_phone')],
    ['public_url', str(raw, 'public_url')],
    ['twilio.account_sid', str(tw, 'account_sid')],
    ['twilio.auth_token', str(tw, 'auth_token')],
    ['twilio.from_number', str(tw, 'from_number')],
    voice === 'relay' ? ['anthropic.api_key', str(an, 'api_key')] : ['openai.api_key', str(oa, 'api_key')],
  ];
  const missing = required.filter(([, v]) => v === undefined).map(([k]) => k);
  if (missing.length) throw new ConfigError(`missing required config: ${missing.join(', ')}`);

  const ownerPhone = str(raw, 'owner_phone')!;
  if (!E164.test(ownerPhone)) throw new ConfigError('owner_phone must be E.164, like +15555550123');
  const fromNumber = str(tw, 'from_number')!;
  if (!E164.test(fromNumber)) throw new ConfigError('twilio.from_number must be E.164');

  const publicUrl = str(raw, 'public_url')!;
  let u: URL;
  try { u = new URL(publicUrl); } catch { throw new ConfigError('public_url must be an https origin like https://host.ts.net'); }
  if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username || u.password || publicUrl.endsWith('/'))
    throw new ConfigError('public_url must be a bare https origin with no path, like https://host.ts.net');

  const timezone = str(raw, 'timezone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!validTimezone(timezone)) throw new ConfigError('timezone must be an IANA zone, like America/New_York');

  const listenPort = num(raw, 'listen_port', 8879);
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) throw new ConfigError('listen_port must be 1-65535');

  const limits = {
    dialsPer10Min: num(li, 'dials_per_10_min', 3),
    dailyDials: num(li, 'daily_dials', 20),
    dailyMinutes: num(li, 'daily_minutes', 30),
    maxCallMinutes: num(li, 'max_call_minutes', 15),
    quietHours: parseQuietHours(li.quiet_hours),
  };
  for (const [k, v] of Object.entries(limits)) {
    if (k !== 'quietHours' && (!Number.isInteger(v) || (v as number) < 1)) throw new ConfigError(`limits.${k} must be a positive integer`);
  }

  return {
    ownerPhone, publicUrl, listenPort, voice, timezone,
    twilio: { accountSid: str(tw, 'account_sid')!, authToken: str(tw, 'auth_token')!, fromNumber },
    anthropic: { apiKey: str(an, 'api_key') ?? '', model: str(an, 'model') ?? 'claude-haiku-5-5' },
    openai: { apiKey: str(oa, 'api_key') ?? '', model: str(oa, 'model') ?? 'gpt-realtime-2.1' },
    limits,
  };
}

/** Every secret value in a config, for redact(). */
export function secretsOf(cfg: Config): string[] {
  return [cfg.twilio.authToken, cfg.anthropic.apiKey, cfg.openai.apiKey].filter((s) => s.length >= 6);
}
