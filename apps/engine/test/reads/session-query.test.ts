import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { issueSessionToken } from '@rawdesk/command-runtime/session-caller';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { controls, maxControlIdBytes } from '../../src/runtime/owner-control.js';
import { cliWire, worldReaders, sessionReadContext } from '../../src/runtime/readers.js';
import { A, B, editor, execution, host, pairPorts, proofWorld, tree } from '../stage-3/task-18/fixture.js';

it('checks the session world and the paired holder before admitting a scoped workspace query', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-session-query-'));
  const store = proofWorld(root, A);
  try {
    pairPorts(store, [{ mode: 'executor', address: execution, allowedWorlds: [A], fingerprint: '1'.repeat(64) }]);
    const read = snapshotReader(store.db);
    const unexpected = () => { throw Error('Unused query service'); };
    const control = controls(store.options, new SharedArrayBuffer(4 + maxControlIdBytes + 65));
    const readers = worldReaders(store.options, control,
      { finalReader: unexpected, worldReader: unexpected, closeFinalReaders: async () => [] });
    let reachedHolder = 0;
    readers['workspaces.list'] = async function* () {
      reachedHolder++;
      yield { entries: [] };
    };
    const run = async (role = editor(A), holder = execution) => {
      const token = issueSessionToken({ role, execution: host, scope: 'world', worldId: role.worldId, tree, occupancyGeneration: 1, sessionId: 'workspace-query' });
      store.commit('test.token', tx => tx.apply(token.changes));
      const outer = { protocolMajor: 1, commandId: 'workspace-query', target: A, method: 'session.query', params: {
        secret: token.secret, command: { protocolMajor: 1, commandId: 'workspace-query', target: holder, method: 'workspaces.list',
          params: { holder, rootId: 'work', relativePath: '.' } },
      } };
      expect(cliWire(outer)).toBe(true);
      const context = { ...sessionReadContext(A, async query => read(query)), caller: store.owner };
      for await (const result of readers['session.query']!(outer, context)) return result;
    };
    expect(await run()).toEqual({ entries: [] });
    await expect(run({ ...editor(A), worldId: B.worldId })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await expect(run(editor(A), { deviceId: 'unpaired', instanceId: 'worktree' })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(reachedHolder).toBe(1);
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
