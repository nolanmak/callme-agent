import { createServer, type Server } from 'node:net';
import { mkdirSync, chmodSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { serveSocket, type Handler } from './protocol.js';

export type ListenSpec = { path: string } | { fd: number };

export interface DaemonOptions {
  listen: ListenSpec;
  idleMs: number;
  /** D20: runs to completion before the socket is served. */
  reconcile: () => Promise<void>;
  handle: Handler;
  hasActiveCall?: () => boolean;
  onHandlerError?: (e: unknown) => void;
}

export interface RunningDaemon { ready: Promise<void>; exited: Promise<void>; stop(): Promise<void>; touch(): void }

/** Which socket to serve: `--fd N` (launchd passes 0), systemd LISTEN_FDS (fd 3), else the path. */
export function activatedListenSpec(args: string[], env: NodeJS.ProcessEnv, socketPath: string, pid = process.pid): ListenSpec {
  const i = args.indexOf('--fd');
  if (i >= 0) {
    const fd = Number(args[i + 1]);
    if (!Number.isInteger(fd) || fd < 0) throw new Error('--fd needs a file descriptor number');
    return { fd };
  }
  if (env.LISTEN_FDS && Number(env.LISTEN_FDS) >= 1 && (!env.LISTEN_PID || Number(env.LISTEN_PID) === pid)) return { fd: 3 };
  return { path: socketPath };
}

export function startDaemon(o: DaemonOptions): RunningDaemon {
  const server: Server = createServer();
  let idleTimer: NodeJS.Timeout | undefined;
  let resolveExit!: () => void;
  const exited = new Promise<void>((r) => { resolveExit = r; });

  const stop = async () => {
    if (idleTimer) clearTimeout(idleTimer);
    await new Promise<void>((r) => server.close(() => r()));
    if ('path' in o.listen) rmSync(o.listen.path, { force: true });
    resolveExit();
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (o.hasActiveCall?.()) { armIdle(); return; }
      void stop();
    }, o.idleMs);
    idleTimer.unref?.();
  };

  if (o.onHandlerError) server.on('handlerError', o.onHandlerError);
  serveSocket(server, o.handle, armIdle);

  const ready = (async () => {
    await o.reconcile();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      if ('path' in o.listen) {
        const dir = dirname(o.listen.path);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        rmSync(o.listen.path, { force: true });
        server.listen(o.listen.path, () => { chmodSync((o.listen as { path: string }).path, 0o600); resolve(); });
      } else {
        server.listen({ fd: o.listen.fd }, () => resolve());
      }
    });
    armIdle();
  })();

  return { ready, exited, stop, touch: armIdle };
}
