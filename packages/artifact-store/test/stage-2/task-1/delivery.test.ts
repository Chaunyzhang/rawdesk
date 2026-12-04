import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createDeliveryStore } from '@rawdesk/artifact-store/delivery';
import type { TransactionReader, VersionedRow } from '@rawdesk/command-runtime/ports';
import type { Assignment, Worktree } from '@rawdesk/contracts/work';

it('publishes and registers company and business artifacts in separate directories', async () => {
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
    async function publish(companyId: string, ownership: Pick<Assignment<'wire'>, 'scope' | 'companyId' | 'businessId'>) {
      const company = { ...holder, companyId };
      const worker = { ...company, roleId: 'worker' };
      const assignment: Assignment<'wire'> = { assignmentId: 'a', dispatchCommandId: 'd', workspace, ...ownership,
        origin: { role: worker, messageId: 'm', conversationId: 'c' } };
      const tree: Worktree = { worktreeId: 't', assignmentId: 'a', worker, checkout: identity, repository: identity,
        holder, state: 'active', version: 1, baseCommit: commit };
      const rows = new Map<string, VersionedRow>([
        ['assignments.assignment/a', { version: 1, value: assignment }], ['workspaces.worktree/t', { version: 1, value: tree }],
      ]);
      const tx: TransactionReader = { company, commitSequence: 1, findReceipt: () => undefined,
        readRow: ({ domain, id }) => rows.get(domain + '/' + id) };
      const store = createDeliveryStore({ root, holder, readCompany: async (_company, read) => read(tx), canRead: () => true,
        worktrees: { identify: async () => ({ top: checkout, head: commit }),
          resolve: async () => ({ selectedPath: checkout, realPath: checkout, identity }) } });
      const artifact = await store.prepare({ protocolMajor: 1, commandId: 'register', method: 'artifacts.register', target: worker,
        params: { assignmentId: 'a', worktreeId: 't', file: { ...workspace, relativePath: 'checkout/report.txt' }, commit, tests: [] } }, tree);
      expect(store.register(tx, artifact).rows?.[0]?.next.value).toEqual(artifact);
      expect(await readFile(join(root, artifact.contentRef), 'utf8')).toBe('交付');
      return dirname(artifact.contentRef);
    }
    const id = '工作室 A/乙';
    const directory = await publish(id, { scope: 'company', companyId: id });
    expect(directory).not.toBe(await publish('另一个公司', { scope: 'company', companyId: '另一个公司' }));
    for (const businessId of [id, 'company\0' + id]) {
      const legacy = createHash('sha256').update(businessId).digest('hex');
      expect(await publish(id, { businessId })).toBe(legacy);
      expect(await publish(id, { scope: 'business', companyId: id, businessId })).toBe(legacy);
      expect(directory).not.toBe(legacy);
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
