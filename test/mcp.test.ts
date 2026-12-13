import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp.js';
import { buildDaemon, type BuiltDaemon } from '../src/main.js';
import { resolvePaths } from '../src/paths.js';
import { FakeTelephony } from './helpers/fakes.js';
import { tempDir, writeConfig } from './helpers/tmp.js';

let daemon: BuiltDaemon; let client: Client; let tel: FakeTelephony;

beforeEach(async () => {
  const home = tempDir();
  process.env.CALLME_AGENT_HOME = home;
  writeConfig(home);
  tel = new FakeTelephony();
  const paths = resolvePaths();
  daemon = await buildDaemon({ paths, listen: { path: paths.socket }, telephony: () => tel, httpPort: 0, logSink: () => {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ socketPath: paths.socket }).connect(a);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
});
afterEach(async () => { await client.close(); await daemon.stop(); delete process.env.CALLME_AGENT_HOME; });

const parse = (r: Record<string, unknown>) => JSON.parse((r.content as Array<{ text: string }>)[0]!.text);

describe('MCP adapter (D16 fallback)', () => {
  it('exposes exactly the five agent operations and no field that could carry a phone number (D6)', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['await_call', 'call_owner', 'end_call', 'get_result', 'reply']);
    const props = tools.flatMap((t) => Object.keys((t.inputSchema as { properties?: object }).properties ?? {}));
    for (const p of props) expect(p).not.toMatch(/phone|number|to|destination/i);
  });

  it('call_owner → await_call → end_call → get_result round trip', async () => {
    const c = parse(await client.callTool({ name: 'call_owner', arguments: { request_id: 'r1', reason: 'Deploy?', brief: 'v2 ready', questions: ['Ship?'] } }));
    expect(c.call_id).toMatch(/^c_/);
    const a = parse(await client.callTool({ name: 'await_call', arguments: { call_id: c.call_id, wait_secs: 1 } }));
    expect(a.events[0].type).toBe('dialing');
    await client.callTool({ name: 'end_call', arguments: { call_id: c.call_id } });
    const r = parse(await client.callTool({ name: 'get_result', arguments: { call_id: c.call_id } }));
    expect(r).toMatchObject({ state: 'ended', outcome: 'canceled' });
  });

  it('daemon errors come back as isError results carrying the typed error', async () => {
    const r = await client.callTool({ name: 'get_result', arguments: { call_id: 'c_00000000000000000000000000' } });
    expect(r.isError).toBe(true);
    expect(parse(r)).toMatchObject({ error: 'unknown_call' });
  });

  it('caps wait_secs below the 60 s MCP tool timeout', async () => {
    const { tools } = await client.listTools();
    const wait = (tools.find((t) => t.name === 'await_call')!.inputSchema as { properties: Record<string, { maximum?: number }> }).properties.wait_secs!;
    expect(wait.maximum).toBe(45);
  });
});
