import { describe, it, expect } from 'vitest';
import { loadConfig, ConfigError } from '../src/config.js';
import { tempDir, writeConfig, VALID_TOML } from './helpers/tmp.js';

describe('loadConfig (D10, D6)', () => {
  it('loads a valid relay config and applies defaults', () => {
    const cfg = loadConfig(writeConfig(tempDir()));
    expect(cfg.ownerPhone).toBe('+15555550123');
    expect(cfg.voice).toBe('relay');
    expect(cfg.listenPort).toBe(8879);
    expect(cfg.limits).toEqual({ dialsPer10Min: 3, dailyDials: 20, dailyMinutes: 30, maxCallMinutes: 15, quietHours: null });
    expect(cfg.anthropic.model).toBe('claude-haiku-5-5');
  });

  it('refuses a config readable by group or other', () => {
    const p = writeConfig(tempDir(), VALID_TOML, 0o644);
    expect(() => loadConfig(p)).toThrow(/must not be readable by group or other/);
  });

  it('reports a missing file as not_configured', () => {
    try { loadConfig('/nonexistent/config.toml'); expect.fail(); }
    catch (e) { expect(e).toBeInstanceOf(ConfigError); expect((e as ConfigError).code).toBe('not_configured'); }
  });

  it('rejects an owner_phone that is not E.164', () => {
    const p = writeConfig(tempDir(), VALID_TOML.replace('"+15555550123"', '"(555) 555-0123"'));
    expect(() => loadConfig(p)).toThrow(/owner_phone must be E\.164/);
  });

  it('requires the OpenAI key only when voice = "realtime"', () => {
    const p = writeConfig(tempDir(), VALID_TOML.replace('voice = "relay"', 'voice = "realtime"'));
    expect(() => loadConfig(p)).toThrow(/openai\.api_key/);
  });

  it('lists every missing required key without echoing secret values', () => {
    const p = writeConfig(tempDir(), 'voice = "relay"\n[twilio]\nauth_token = "s3cret-value"\n');
    try { loadConfig(p); expect.fail(); }
    catch (e) {
      const m = (e as Error).message;
      for (const k of ['owner_phone', 'public_url', 'twilio.account_sid', 'twilio.from_number', 'anthropic.api_key']) expect(m).toContain(k);
      expect(m).not.toContain('s3cret-value');
    }
  });

  it('validates quiet_hours format and timezone', () => {
    expect(loadConfig(writeConfig(tempDir(), VALID_TOML + '\n[limits]\nquiet_hours = "22:00-08:00"\n')).limits.quietHours)
      .toEqual({ start: 22 * 60, end: 8 * 60 });
    expect(() => loadConfig(writeConfig(tempDir(), VALID_TOML + '\n[limits]\nquiet_hours = "10pm-8am"\n'))).toThrow(/quiet_hours/);
    expect(() => loadConfig(writeConfig(tempDir(), VALID_TOML.replace('America/New_York', 'Mars/Olympus')))).toThrow(/timezone/);
  });

  it('rejects a public_url that is not a bare https origin', () => {
    const p = writeConfig(tempDir(), VALID_TOML.replace('https://example.ts.net', 'http://example.ts.net/path'));
    expect(() => loadConfig(p)).toThrow(/public_url/);
  });
});
