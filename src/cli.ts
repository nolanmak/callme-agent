import { readFileSync } from 'node:fs';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { createHash } from 'node:crypto';
import { ApiError, EXIT_CODES, type ErrorCode } from './errors.js';
import { request } from './protocol.js';
import { resolvePaths } from './paths.js';

export interface Io {
  stdout(s: string): void;
  stderr(s: string): void;
  isTTY?: boolean;
  readStdin?: () => Promise<string>;
}

export const defaultIo: Io = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  isTTY: Boolean(process.stdin.isTTY),
  readStdin: async () => { const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer); return Buffer.concat(chunks).toString('utf8'); },
};

export const EX_USAGE = 64;

class UsageError extends Error {}

interface Command { summary: string; run(args: string[], io: Io): Promise<number> }

const json = (io: Io, v: unknown) => io.stdout(JSON.stringify(v, null, 2) + '\n');

async function daemonOp(io: Io, op: string, params: unknown): Promise<number> {
  try {
    json(io, await request(resolvePaths().socket, op, params, { timeoutMs: 60_000 }));
    return 0;
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError('internal', (e as Error).message);
    json(io, err.toJSON());
    return EXIT_CODES[err.code as ErrorCode] ?? 70;
  }
}

function parse(args: string[], options: ParseArgsOptionsConfig, positionals: number) {
  let r;
  try { r = parseArgs({ args, options, allowPositionals: true, strict: true }); }
  catch (e) { throw new UsageError((e as Error).message); }
  if (r.positionals.length !== positionals) throw new UsageError(`expected ${positionals} argument(s), got ${r.positionals.length}`);
  return r;
}

const requireTty = (io: Io, name: string) => {
  if (!io.isTTY) throw new UsageError(`${name} is an operator command and needs an interactive terminal (R1)`);
};

const notYet = (name: string): Command['run'] => async (_a, io) => { io.stderr(`callme-agent ${name}: not implemented yet\n`); return 70; };

export const commands: Record<string, Command> = {
  call: {
    summary: 'Place a call to the owner (agent API)',
    async run(args, io) {
      const { values } = parse(args, {
        reason: { type: 'string' }, 'brief-file': { type: 'string' }, brief: { type: 'string' },
        question: { type: 'string', multiple: true }, 'request-id': { type: 'string' },
      }, 0);
      if (!values.reason) throw new UsageError('--reason is required');
      let brief: string;
      if (typeof values['brief-file'] === 'string') {
        try { brief = readFileSync(values['brief-file'], 'utf8'); } catch { throw new UsageError(`cannot read --brief-file ${values['brief-file']}`); }
      } else if (values.brief === '-') {
        brief = await (io.readStdin ?? (async () => ''))();
      } else if (typeof values.brief === 'string') {
        brief = values.brief;
      } else throw new UsageError('give the brief with --brief-file PATH or --brief - (stdin)');
      const questions = (values.question as string[] | undefined) ?? [];
      const reason = values.reason as string;
      const requestId = (values['request-id'] as string | undefined)
        ?? 'auto-' + createHash('sha256').update(JSON.stringify([reason, brief, questions])).digest('hex').slice(0, 32);
      return daemonOp(io, 'call', { request_id: requestId, reason, brief, questions });
    },
  },
  await: {
    summary: 'Wait for new call events (agent API)',
    async run(args, io) {
      const { values, positionals } = parse(args, { cursor: { type: 'string' }, wait: { type: 'string' } }, 1);
      const params: Record<string, unknown> = { call_id: positionals[0] };
      if (values.cursor !== undefined) params.cursor = Number(values.cursor);
      if (values.wait !== undefined) params.wait_secs = Number(values.wait);
      return daemonOp(io, 'await', params);
    },
  },
  reply: {
    summary: 'Answer a question asked on the call (agent API)',
    async run(args, io) {
      const { positionals } = parse(args, {}, 3);
      return daemonOp(io, 'reply', { call_id: positionals[0], question_id: positionals[1], text: positionals[2] });
    },
  },
  end: { summary: 'Hang up a call (agent API)', async run(args, io) { const { positionals } = parse(args, {}, 1); return daemonOp(io, 'end', { call_id: positionals[0] }); } },
  result: { summary: 'Print the final result of a call (agent API)', async run(args, io) { const { positionals } = parse(args, {}, 1); return daemonOp(io, 'result', { call_id: positionals[0] }); } },
  mcp: { summary: 'Run the optional stdio MCP adapter', run: notYet('mcp') },
  daemon: {
    summary: 'Run the daemon (started by launchd/systemd)',
    async run(args) {
      const { runDaemonProcess } = await import('./daemon-process.js');
      return runDaemonProcess(args);
    },
  },
  setup: {
    summary: 'Write config and install the socket-activation unit (operator)',
    async run(args, io) {
      requireTty(io, 'setup');
      const { runSetup } = await import('./setup.js');
      return runSetup(args, io);
    },
  },
  disable: { summary: 'Refuse new calls and hang up a live one (operator)', async run(args, io) { parse(args, {}, 0); requireTty(io, 'disable'); return daemonOp(io, 'operator.disable', {}); } },
  enable: { summary: 'Allow calls again (operator)', async run(args, io) { parse(args, {}, 0); requireTty(io, 'enable'); return daemonOp(io, 'operator.enable', {}); } },
  status: { summary: 'Show daemon, config and limit status (operator)', async run(args, io) { parse(args, {}, 0); return daemonOp(io, 'operator.status', {}); } },
};

export function usage(): string {
  const width = Math.max(...Object.keys(commands).map((c) => c.length));
  const lines = Object.entries(commands).map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`);
  return `Usage: callme-agent <command> [options]\n\nCommands:\n${lines.join('\n')}\n`;
}

export async function runCli(argv: string[], io: Io = defaultIo): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') { io.stdout(usage()); return 0; }
  const command = commands[cmd];
  if (!command) { io.stderr(`callme-agent: unknown command: ${cmd}\n\n${usage()}`); return EX_USAGE; }
  try { return await command.run(rest, io); }
  catch (e) {
    if (e instanceof UsageError) { io.stderr(`callme-agent ${cmd}: ${e.message}\n`); return EX_USAGE; }
    throw e;
  }
}
