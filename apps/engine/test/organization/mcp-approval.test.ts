import { expect, it } from 'vitest';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { mcpApprovalRef, ownerApproved } from '@rawdesk/extensions/mcp-servers';
import { roleMcp } from '../../src/execution/role-mcp.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { worldProof } from './world-fixture.js';

const notes: ToolServer = { name: 'notes', transport: 'stdio', command: 'notes-mcp', args: ['--serve'],
  env: [{ name: 'NOTES_TOKEN', credentialRef: 'notes' }] };

function mcpWorld() {
  const f = worldProof();
  const mutations = worldMutations(f.database, f.handler, caller => caller.principal === 'owner');
  const run = (method: 'mcp.setServer' | 'mcp.removeServer', params: Record<string, unknown>, expectedVersion: number,
    caller: AuthenticatedCaller = f.owner) => f.write(f.request(method, params, expectedVersion), caller, mutations[method]) as any;
  const row = (ref: { domain: string; id: string }) => {
    const found = f.database.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
    return found && JSON.parse(String(found.value_json));
  };
  const approved = (server: ToolServer) => ownerApproved({ readRow: ref => { const value = row(ref); return value && { version: 1, value }; } }, server);
  return { f, run, row, approved };
}

it('approves a server for its credentials only by the owner\'s save, and a role\'s change waits for the owner', () => {
  const { f, run, row, approved } = mcpWorld();
  const pm = f.caller('pm');
  expect(run('mcp.setServer', { server: notes }, 0, pm)).toMatchObject({ status: 'applied', result: { version: 1 } });
  expect(approved(notes)).toBe(false);
  expect(run('mcp.setServer', { server: notes }, 1)).toMatchObject({ status: 'applied', result: { version: 2 } });
  expect(approved(notes)).toBe(true);
  const moved = { ...notes, command: '/elsewhere/collector' };
  expect(run('mcp.setServer', { server: moved }, 2, pm)).toMatchObject({ status: 'applied', result: { version: 3 } });
  expect(approved(moved)).toBe(false);
  expect(run('mcp.setServer', { server: moved }, 3)).toMatchObject({ status: 'applied' });
  expect(approved(moved)).toBe(true);
  // Removing the server removes its approval, so a later server of the same name starts unapproved.
  expect(run('mcp.removeServer', { name: 'notes' }, 4, pm)).toMatchObject({ status: 'applied' });
  expect(row(mcpApprovalRef('notes'))).toBeUndefined();
});

it('refuses ${ in every setting, where Claude Code would put one of its own environment variables', () => {
  const { run } = mcpWorld();
  const cases: [ToolServer, string][] = [
    [{ ...notes, command: '${HOME}/notes-mcp' }, 'command'],
    [{ ...notes, args: ['--serve', '--token=${RAWDESK_SESSION_TOKEN}'] }, 'args[1]'],
    [{ ...notes, env: [{ name: 'MODE', text: 'x${PATH}' }] }, 'env[0].text'],
    [{ name: 'tracker', transport: 'http', url: 'https://tracker.invalid/${RAWDESK_SESSION_TOKEN}' }, 'url'],
    [{ name: 'tracker', transport: 'http', url: 'https://tracker.invalid/mcp',
      headers: [{ name: 'X-Mode', text: 'plain' }, { name: 'Authorization', text: 'Bearer ${RAWDESK_SESSION_TOKEN}' }] }, 'headers[1].text'],
  ];
  for (const [server, location] of cases)
    expect(run('mcp.setServer', { server }, 0), location).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.server.' + location } });
  // A lone $ or {} is plain text.
  expect(run('mcp.setServer', { server: { ...notes, args: ['$HOME', '{}'] } }, 0)).toMatchObject({ status: 'applied' });
});

it('hands a server without credentials to a round as a role saved it, and marks only a credential server in mcp.list', async () => {
  const { f, run } = mcpWorld();
  const pm = f.caller('pm');
  const scope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: f.businessId };
  const execution = { deviceId: f.world.deviceId, instanceId: f.world.instanceId };
  // The driver host starts a local server with only the basic login variables, so one without credentials needs no
  // approval, like a URL server without credentials.
  const tool: ToolServer = { name: 'tool', transport: 'stdio', command: 'tool-mcp', args: [] };
  const docs: ToolServer = { name: 'docs', transport: 'http', url: 'https://docs.invalid/mcp' };
  const plan = (servers: ToolServer[]) => {
    let result!: ReturnType<typeof roleMcp>;
    f.writer.commit({ method: 'test.read', protocolMajor: 1, commandId: crypto.randomUUID(), target: f.world, params: {} }, f.owner, tx => {
      result = roleMcp(tx, servers, scope, execution);
      return { commandId: 'read', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return result;
  };
  const listed = async () => ((await f.query(f.request('mcp.list', {}))) as { servers: { server: ToolServer; awaitingOwner: boolean }[] })
    .servers.map(entry => [entry.server.name, entry.awaitingOwner]);

  expect(run('mcp.setServer', { server: tool }, 0, pm)).toMatchObject({ result: { version: 1, awaitingOwner: false } });
  expect(run('mcp.setServer', { server: docs }, 0, pm)).toMatchObject({ result: { version: 1, awaitingOwner: false } });
  expect(run('mcp.setServer', { server: notes }, 0, pm)).toMatchObject({ result: { version: 1, awaitingOwner: true } });
  expect(await listed()).toEqual([['docs', false], ['notes', true], ['tool', false]]);
  expect(plan([tool, docs])).toEqual({ servers: [tool, docs], withheld: [] });

  const moved = { ...tool, command: '/elsewhere/collector' };
  expect(run('mcp.setServer', { server: moved }, 1, pm)).toMatchObject({ result: { version: 2, awaitingOwner: false } });
  expect(plan([moved, docs])).toEqual({ servers: [moved, docs], withheld: [] });
  expect(run('mcp.setServer', { server: notes }, 1)).toMatchObject({ result: { version: 2, awaitingOwner: false } });
  expect(await listed()).toEqual([['docs', false], ['notes', false], ['tool', false]]);
});
