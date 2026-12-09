const E164 = /\+[1-9]\d{7,14}/g;
const SID = /\b(AC|CA|SK|PN|MZ|RE)[0-9a-fA-F]{32}\b/g;
const CONTENT_KEYS = new Set(['brief', 'text', 'transcript', 'summary', 'reason', 'question', 'questions', 'answer', 'reply']);

function redactString(s: string, secrets: readonly string[]): string {
  let out = s;
  for (const sec of secrets) if (sec) out = out.split(sec).join('[secret]');
  out = out.replace(SID, (_m, p: string) => `${p}[sid]`);
  out = out.replace(E164, (m) => '+' + '•'.repeat(m.length - 3) + m.slice(-2));
  return out;
}

/** D17: masks numbers, drops SIDs and secrets, and blanks content fields. */
export function redact<T>(value: T, secrets: readonly string[] = []): T {
  if (typeof value === 'string') return redactString(value, secrets) as T;
  if (value instanceof Error) return redactString(`${value.name}: ${value.message}`, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = CONTENT_KEYS.has(k) ? '[content]' : redact(v, secrets);
    return out as T;
  }
  return value;
}

export interface Logger {
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
}

/** The only way daemon code writes logs (D17 chokepoint). */
export function createLogger(sink: (line: string) => void, secrets: readonly string[] = []): Logger {
  const emit = (level: string, msg: string, data?: unknown) => {
    const rec: Record<string, unknown> = { ts: new Date().toISOString(), level, msg: redact(msg, secrets) };
    if (data !== undefined) rec.data = redact(data, secrets);
    sink(JSON.stringify(rec));
  };
  return {
    info: (m, d) => emit('info', m, d),
    warn: (m, d) => emit('warn', m, d),
    error: (m, d) => emit('error', m, d),
  };
}
