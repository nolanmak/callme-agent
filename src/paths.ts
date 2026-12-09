import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Paths { config: string; stateDir: string; db: string; socket: string; logFile: string }

export function resolvePaths(o: { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv } = {}): Paths {
  const platform = o.platform ?? process.platform;
  const home = o.home ?? homedir();
  const env = o.env ?? process.env;
  if (env.CALLME_AGENT_HOME) {
    const h = env.CALLME_AGENT_HOME;
    return { config: join(h, 'config.toml'), stateDir: join(h, 'state'), db: join(h, 'state', 'calls.db'), socket: join(h, 'run', 'daemon.sock'), logFile: join(h, 'state', 'daemon.log') };
  }
  const config = join(home, '.config', 'callme-agent', 'config.toml');
  const stateDir = join(home, '.local', 'state', 'callme-agent');
  const socket = platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'callme-agent', 'daemon.sock')
    : join(env.XDG_RUNTIME_DIR ?? join('/tmp', `callme-agent-${process.getuid?.() ?? 'user'}`), 'callme-agent', 'daemon.sock');
  const logFile = platform === 'darwin' ? join(home, 'Library', 'Logs', 'callme-agent.log') : join(stateDir, 'daemon.log');
  return { config, stateDir, db: join(stateDir, 'calls.db'), socket, logFile };
}
