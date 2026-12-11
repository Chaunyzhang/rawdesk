import { expect, it } from 'vitest';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { mcpApprovalRef, ownerApproved } from '@rawdesk/extensions/mcp-servers';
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
