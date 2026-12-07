import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { createSessionIdentity } from '../../../src/mcp/identity.js';
import { sessionWorkspaceAuthority } from '../../../src/mcp/peer-rpc.js';
import { callCli, createSessionServer, createSessionTools } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';
import { A, editor, execution, host, pairPorts, proofWorld, tree } from '../task-18/fixture.js';

it('enforces the same paired workspace authority on the local CLI and MCP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fxa-session-')), f = proofWorld(root, A);
  try {
    const session = { role: editor(A), execution: host, tree, scope: 'node' as const, worldId: A.worldId, scopeId: 'editorial',
      occupancyGeneration: 1, sessionId: 'active', tokenDigest: sessionDigest('fixture'), revoked: false };
    const identity = createSessionIdentity(d => d === session.tokenDigest ? session : undefined, () => []);
    const read = vi.fn(async () => ({ entries: [] }));
    const tools = createSessionTools(groups, new Map([['workspaces.list', read]]));
    const link = { peer: host, local: host, engineLaunchId: 'engine', connectionGeneration: 1 };
    const verify = sessionWorkspaceAuthority(f.commit);
    const mcp = createSessionServer(tools, identity, link, verify);
    const args = { target: execution, params: { holder: execution, rootId: 'work', relativePath: '.' } };
    const cli = () => callCli(tools, identity, 'fixture', host, host, { protocolMajor: 1, commandId: 'ls', method: 'workspaces.list', ...args }, verify);
    async function http() {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workspaces_list', arguments: args } });
      const bytes = Buffer.from('POST /fixture HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
      const response = await mcp.forward({ kind: 'tree.mcpRequest', tree, commandId: 'ls', sequence: 1, bytesBase64: bytes.toString('base64'),
        header: { sender: host, receiver: host, protocolMajor: 1, connectionGeneration: 1, engineLaunchId: 'engine', requestId: 'mcp' } }, session);
      return JSON.parse(Buffer.from(response.bytesBase64, 'base64').toString().split('\r\n\r\n')[1]!);
    }
    await expect(cli()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(JSON.parse((await http()).result.content[0].text)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(read).not.toHaveBeenCalled();
    pairPorts(f, [{ address: execution, mode: 'executor', fingerprint: '1'.repeat(64), allowedWorlds: [A] }]);
    await expect(cli()).resolves.toEqual({ entries: [] });
    expect(await http()).toHaveProperty('result');
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await f.close(); rmSync(root, { recursive: true, force: true }); }
});
