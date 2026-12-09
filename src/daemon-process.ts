import { activatedListenSpec } from './daemon.js';
import { buildDaemon } from './main.js';
import { resolvePaths } from './paths.js';

/** Entry for `callme-agent daemon`, run by launchd (--fd 0) or systemd (LISTEN_FDS). */
export async function runDaemonProcess(args: string[]): Promise<number> {
  const paths = resolvePaths();
  const built = await buildDaemon({ paths, listen: activatedListenSpec(args, process.env, paths.socket) });
  await built.daemon.exited;
  await built.stop();
  return 0;
}
