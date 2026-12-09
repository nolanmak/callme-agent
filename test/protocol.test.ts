import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { serveSocket, request } from '../src/protocol.js';
import { ApiError } from '../src/errors.js';
import { tempDir } from './helpers/tmp.js';

describe('socket protocol (D18)', () => {
  it('round-trips requests and typed errors as newline-delimited JSON', async () => {
    const sock = join(tempDir(), 'd.sock');
    const server = createServer();
    serveSocket(server, async (op, params) => {
      if (op === 'echo') return params;
      throw new ApiError('rate_limited', 'slow down', 42);
    });
    await new Promise<void>((r) => server.listen(sock, r));
    try {
      expect(await request(sock, 'echo', { a: 1 })).toEqual({ a: 1 });
      await expect(request(sock, 'boom', {})).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 42 });
    } finally { server.close(); }
  });

  it('rejects a protocol version mismatch with invalid_request', async () => {
    const sock = join(tempDir(), 'd.sock');
    const server = createServer();
    serveSocket(server, async () => 'ok');
    await new Promise<void>((r) => server.listen(sock, r));
    try {
      await expect(request(sock, 'x', {}, { version: 99 })).rejects.toMatchObject({ code: 'invalid_request', message: expect.stringMatching(/re-run setup/) });
    } finally { server.close(); }
  });

  it('reports daemon_unreachable when nothing listens', async () => {
    await expect(request(join(tempDir(), 'none.sock'), 'x', {})).rejects.toMatchObject({ code: 'daemon_unreachable' });
  });

  it('maps unexpected handler exceptions to internal without leaking details', async () => {
    const sock = join(tempDir(), 'd.sock');
    const server = createServer();
    serveSocket(server, async () => { throw new Error('db exploded at +15555550123'); });
    await new Promise<void>((r) => server.listen(sock, r));
    try {
      await expect(request(sock, 'x', {})).rejects.toMatchObject({ code: 'internal', message: 'internal error; see daemon log' });
    } finally { server.close(); }
  });
});
