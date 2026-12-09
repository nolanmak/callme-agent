import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { timingSafeEqual } from 'node:crypto';
import type { Config } from './config.js';
import type { CallLifecycle } from './lifecycle.js';
import type { Logger } from './redact.js';
import type { CallRow, Store } from './store.js';
import { verifyTwilioSignature } from './twilio.js';

const ROUTE = /^\/twilio\/(answer|status|relay|stream)\/(c_[0-9A-Z]{26})\/([0-9a-f]{32})$/;
const MAX_BODY = 64 * 1024;

export interface HttpDeps {
  port: number;
  host: string;
  config: () => Config;
  store: Store;
  lifecycle: CallLifecycle;
  log: Logger;
  /** D4: WebSocket upgrades for relay/stream, handed to the voice layer after the token check. */
  onUpgrade?: (kind: 'relay' | 'stream', call: CallRow, req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

export interface HttpServer { server: Server; close(): Promise<void> }

function tokenOk(call: CallRow, token: string): boolean {
  const a = Buffer.from(call.token), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readForm(req: IncomingMessage): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_BODY) { req.destroy(); resolve(null); } else chunks.push(c); });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))));
    req.on('error', () => resolve(null));
  });
}

/** D5: plain HTTP/WS on loopback behind the ingress. Every route needs the per-call token; POSTs also need a valid signature. */
export function startHttp(d: HttpDeps): Promise<HttpServer> {
  const send = (res: ServerResponse, status: number, body = '', type = 'text/plain') => { res.writeHead(status, { 'Content-Type': type }); res.end(body); };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const m = ROUTE.exec(url.pathname);
      if (!m || req.method !== 'POST' || (m[1] !== 'answer' && m[1] !== 'status')) return send(res, 404);
      const call = d.store.getCall(m[2]!);
      if (!call) return send(res, 404);
      if (!tokenOk(call, m[3]!)) return send(res, 403);
      const form = await readForm(req);
      if (!form) return send(res, 400);
      const cfg = d.config();
      const sigHeader = req.headers['x-twilio-signature'];
      if (!verifyTwilioSignature(cfg.twilio.authToken, cfg.publicUrl + url.pathname + url.search, form, Array.isArray(sigHeader) ? sigHeader[0] : sigHeader)) {
        d.log.warn('rejected a webhook with a bad signature', { call_id: call.id, kind: m[1] });
        return send(res, 403);
      }
      if (m[1] === 'answer') return send(res, 200, d.lifecycle.handleAnswer(call, form), 'text/xml');
      d.lifecycle.handleStatus(call, form);
      return send(res, 200);
    } catch (e) {
      d.log.error('webhook handler failed', { error: e });
      if (!res.headersSent) send(res, 500);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const m = ROUTE.exec(url.pathname);
    const call = m ? d.store.getCall(m[2]!) : null;
    if (!m || (m[1] !== 'relay' && m[1] !== 'stream') || !call || !d.onUpgrade) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    if (!tokenOk(call, m[3]!) || call.state !== 'in_progress') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    d.onUpgrade(m[1] as 'relay' | 'stream', call, req, socket, head);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(d.port, d.host, () => resolve({ server, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) }));
  });
}
