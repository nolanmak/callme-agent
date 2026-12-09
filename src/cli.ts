export interface Io {
  stdout(s: string): void;
  stderr(s: string): void;
}

export const defaultIo: Io = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
};

/** Exit code for command-line usage errors (sysexits EX_USAGE). */
export const EX_USAGE = 64;

interface Command {
  summary: string;
  run(args: string[], io: Io): Promise<number>;
}

const notYet = (name: string): Command['run'] => async (_args, io) => {
  io.stderr(`callme-agent ${name}: not implemented yet\n`);
  return 70;
};

export const commands: Record<string, Command> = {
  call: { summary: 'Place a call to the owner (agent API)', run: notYet('call') },
  await: { summary: 'Wait for new call events (agent API)', run: notYet('await') },
  reply: { summary: 'Answer a question asked on the call (agent API)', run: notYet('reply') },
  end: { summary: 'Hang up a call (agent API)', run: notYet('end') },
  result: { summary: 'Print the final result of a call (agent API)', run: notYet('result') },
  mcp: { summary: 'Run the optional stdio MCP adapter', run: notYet('mcp') },
  daemon: { summary: 'Run the daemon (started by launchd/systemd)', run: notYet('daemon') },
  setup: { summary: 'Write config and install the socket-activation unit (operator)', run: notYet('setup') },
  disable: { summary: 'Refuse new calls until enabled (operator)', run: notYet('disable') },
  enable: { summary: 'Allow calls again (operator)', run: notYet('enable') },
  status: { summary: 'Show daemon, config and limit status (operator)', run: notYet('status') },
};

export function usage(): string {
  const width = Math.max(...Object.keys(commands).map((c) => c.length));
  const lines = Object.entries(commands).map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`);
  return `Usage: callme-agent <command> [options]\n\nCommands:\n${lines.join('\n')}\n`;
}

export async function runCli(argv: string[], io: Io = defaultIo): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.stdout(usage());
    return 0;
  }
  const command = commands[cmd];
  if (!command) {
    io.stderr(`callme-agent: unknown command: ${cmd}\n\n${usage()}`);
    return EX_USAGE;
  }
  return command.run(rest, io);
}
