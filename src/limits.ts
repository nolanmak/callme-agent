import type { Config } from './config.js';
import type { Store } from './store.js';
import { ApiError } from './errors.js';

const TEN_MIN = 10 * 60_000;
const DAY = 86400_000;

/** YYYY-MM-DD of instant `ts` in time zone `tz`. */
export function localDayKey(ts: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ts);
}

function localMinutes(ts: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ts);
  const h = Number(parts.find((p) => p.type === 'hour')!.value);
  const m = Number(parts.find((p) => p.type === 'minute')!.value);
  return h * 60 + m;
}

function inQuietHours(cfg: Config, now: number): boolean {
  const q = cfg.limits.quietHours;
  if (!q) return false;
  const m = localMinutes(now, cfg.timezone);
  return q.start < q.end ? m >= q.start && m < q.end : m >= q.start || m < q.end;
}

function todaysUsage(store: Store, cfg: Config, now: number): { dials: number; seconds: number } {
  const today = localDayKey(now, cfg.timezone);
  const dials = store.dialAttemptsSince(now - DAY - 3600_000).filter((t) => localDayKey(t, cfg.timezone) === today).length;
  const seconds = store.callsSince(now - DAY - 3600_000)
    .filter((c) => localDayKey(c.createdAt, cfg.timezone) === today)
    .reduce((s, c) => s + (c.durationS ?? 0), 0);
  return { dials, seconds };
}

/** Seconds of call time left today, capped by max_call_minutes (D7). */
export function timeLimitSeconds(store: Store, cfg: Config, now: number): number {
  const remaining = cfg.limits.dailyMinutes * 60 - todaysUsage(store, cfg, now).seconds;
  return Math.max(0, Math.min(cfg.limits.maxCallMinutes * 60, remaining));
}

/** D7 checks in order. Returns null when a call may be placed. */
export function checkCallAllowed(store: Store, cfg: Config, now: number): ApiError | null {
  if (store.isDisabled()) return new ApiError('disabled', 'calls are disabled (an operator ran callme-agent disable)');
  if (inQuietHours(cfg, now)) return new ApiError('quiet_hours', 'quiet hours are in effect; the call was not placed');
  if (store.activeCall()) return new ApiError('call_in_progress', 'another call is in progress; wait for it to end');
  const recent = store.dialAttemptsSince(now - TEN_MIN);
  if (recent.length >= cfg.limits.dialsPer10Min) {
    const oldest = recent[recent.length - cfg.limits.dialsPer10Min]!;
    return new ApiError('rate_limited', `at most ${cfg.limits.dialsPer10Min} dial attempts per 10 minutes`, Math.ceil((oldest + TEN_MIN - now) / 1000));
  }
  const usage = todaysUsage(store, cfg, now);
  if (usage.dials >= cfg.limits.dailyDials) return new ApiError('daily_cap', `daily limit of ${cfg.limits.dailyDials} dial attempts reached`);
  if (timeLimitSeconds(store, cfg, now) < 60) return new ApiError('daily_cap', `daily limit of ${cfg.limits.dailyMinutes} call minutes reached`);
  return null;
}

/** Read-only usage figures for `callme-agent status`. */
export function usageSummary(store: Store, cfg: Config, now: number) {
  const u = todaysUsage(store, cfg, now);
  return {
    dials_last_10_min: store.dialAttemptsSince(now - TEN_MIN).length,
    dials_today: u.dials,
    minutes_today: Math.round((u.seconds / 60) * 10) / 10,
    max_dials_per_10_min: cfg.limits.dialsPer10Min,
    max_dials_per_day: cfg.limits.dailyDials,
    max_minutes_per_day: cfg.limits.dailyMinutes,
  };
}
