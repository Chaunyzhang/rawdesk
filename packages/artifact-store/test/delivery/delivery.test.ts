import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createDeliveryStore } from '@rawdesk/artifact-store/delivery';
import type { TransactionReader, VersionedRow } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope } from '@rawdesk/contracts/base';
import type { Assignment, Worktree } from '@rawdesk/contracts/work';

it('publishes and registers world and node artifacts in separate directories', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'rawdesk-artifact-scope-'));
  try {
    const checkout = join(await realpath(scratch), 'checkout');
    const root = join(scratch, 'artifacts');
    await mkdir(checkout);
    await writeFile(join(checkout, 'report.txt'), '交付');
    const holder = { deviceId: 'mac', instanceId: 'dev' };
    const workspace = { ownerDeviceId: holder.deviceId, rootId: 'root', relativePath: 'checkout' };
    const identity = { workspace, volumeId: 'volume', fileId: 'file' };
    const commit = 'a'.repeat(40);
    async function publish(worldId: string, ownership: ExecutionScope) {
      const world = { ...holder, worldId };
      const worker = { ...world, roleId: 'worker' };
      const assignment: Assignment = { assignmentId: 'a', dispatchCommandId: 'd', workspace, ...ownership,
        origin: { role: worker, messageId: 'm', conversationId: 'c' } };
      const tree: Worktree = { worktreeId: 't', assignmentId: 'a', worker, checkout: identity, repository: identity,
        holder, state: 'active', version: 1, baseCommit: commit };
      const rows = new Map<string, VersionedRow>([
        ['assignments.assignment/a', { version: 1, value: assignment }], ['workspaces.worktree/t', { version: 1, value: tree }],
      ]);
      const tx: TransactionReader = { world, commitSequence: 1, findReceipt: () => undefined,
        readRow: ({ domain, id }) => rows.get(domain + '/' + id) };
      const store = createDeliveryStore({ root, holder, testSkipSync: true, readWorld: async (_world, read) => read(tx), canRead: () => true,
        worktrees: { identify: async () => ({ top: checkout, head: commit }),
          resolve: async () => ({ selectedPath: checkout, realPath: checkout, identity }) } });
      const artifact = await store.prepare({ protocolMajor: 1, commandId: 'register', method: 'artifacts.register', target: worker,
        params: { assignmentId: 'a', worktreeId: 't', file: { ...workspace, relativePath: 'checkout/report.txt' }, commit, tests: [] } }, tree);
      expect(store.register(tx, artifact).rows?.[0]?.next.value).toEqual(artifact);
      expect(await readFile(join(root, artifact.contentRef), 'utf8')).toBe('交付');
      return dirname(artifact.contentRef);
    }
    const id = '工作室 A/乙';
    const directory = await publish(id, { scope: 'world', worldId: id });
    expect(directory).not.toBe(await publish('另一个世界', { scope: 'world', worldId: '另一个世界' }));
    for (const scopeId of [id, 'world\0' + id]) {
      const nodeDir = await publish(id, { scope: 'node', worldId: id, scopeId });
      expect(nodeDir).not.toBe(directory);
    }
    expect(await publish(id, { scope: 'node', worldId: id, scopeId: id }))
      .not.toBe(await publish(id, { scope: 'node', worldId: id, scopeId: 'world\0' + id }));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
