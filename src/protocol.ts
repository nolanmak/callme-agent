import { connect, type Server, type Socket } from 'node:net';
import { ApiError, type ApiErrorBody, type ErrorCode, EXIT_CODES } from './errors.js';

/** D18 wire version. Bump on any incompatible change. */
export const PROTOCOL_VERSION = 1;
const MAX_LINE = 64 * 1024;

export type Handler = (op: string, params: unknown) => Promise<unknown>;

function lines(sock: Socket, onLine: (line: string) => void): void {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk: string) => {
    buf += chunk;
    if (buf.length > MAX_LINE && !buf.includes('\n')) { sock.destroy(); return; }
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) onLine(l); }
  });
}

/** Serves D18 requests on an already-created net.Server (bound by path or by an activated fd). */
export function serveSocket(server: Server, handle: Handler, onActivity: () => void = () => {}): void {
  server.on('connection', (sock) => {
    onActivity();
    sock.on('error', () => {});
    lines(sock, async (line) => {
      onActivity();
      let id: unknown = null;
      const reply = (body: object) => { if (!sock.destroyed) sock.write(JSON.stringify({ v: PROTOCOL_VERSION, id, ...body }) + '\n'); };
      try {
        const msg = JSON.parse(line) as { v?: unknown; id?: unknown; op?: unknown; params?: unknown };
        id = msg.id ?? null;
        if (msg.v !== PROTOCOL_VERSION) throw new ApiError('invalid_request', `daemon speaks protocol v${PROTOCOL_VERSION}; re-run setup`);
        if (typeof msg.op !== 'string') throw new ApiError('invalid_request', 'missing op');
        reply({ ok: true, result: await handle(msg.op, msg.params ?? {}) });
      } catch (e) {
        const err = e instanceof ApiError ? e : e instanceof SyntaxError ? new ApiError('invalid_request', 'request is not valid JSON') : new ApiError('internal', 'internal error; see daemon log');
        if (!(e instanceof ApiError) && !(e instanceof SyntaxError)) server.emit('handlerError', e);
        reply({ ok: false, error: err.toJSON() });
      }
    });
  });
}

/** One request over the daemon socket. Rejects with ApiError (daemon_unreachable when it can't connect). */
export function request(socketPath: string, op: string, params: unknown, opts: { version?: number; timeoutMs?: number } = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let done = false;
    const finish = (fn: () => void) => { if (!done) { done = true; sock.destroy(); fn(); } };
    const timer = setTimeout(() => finish(() => reject(new ApiError('internal', 'daemon did not answer in time'))), opts.timeoutMs ?? 60_000);
    sock.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      finish(() => reject(new ApiError('daemon_unreachable', `cannot reach the callme-agent daemon at ${socketPath} (${e.code ?? e.message}); run callme-agent setup, or use the MCP adapter if a sandbox blocks the socket`)));
    });
    sock.on('connect', () => sock.write(JSON.stringify({ v: opts.version ?? PROTOCOL_VERSION, id: 1, op, params }) + '\n'));
    lines(sock, (line) => {
      clearTimeout(timer);
      finish(() => {
        try {
          const msg = JSON.parse(line) as { ok: boolean; result?: unknown; error?: ApiErrorBody };
          if (msg.ok) resolve(msg.result);
          else {
            const code = (msg.error?.error && msg.error.error in EXIT_CODES ? msg.error.error : 'internal') as ErrorCode;
            reject(new ApiError(code, msg.error?.message ?? 'error', msg.error?.retry_after));
          }
        } catch { reject(new ApiError('internal', 'daemon sent an invalid response')); }
      });
    });
  });
}
