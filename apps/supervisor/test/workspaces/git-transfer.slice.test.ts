import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkWorkspaceTransferReceipt, type WorkspaceTransferReceipt } from '@rawdesk/contracts/devices';
import type { TransferWorkspaceParams, WorkspaceFileContents, WorkspaceListing } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { expect, it } from 'vitest';
import { address, git, incoming, repository, route, wire, workspaceNetwork } from '../stage-3/task-13/paired-workspaces.js';

it('moves a Git pack and selected changes, refuses a dirty update and recovers a lost completion reply', async () => {
  const network = workspaceNetwork(), lifetime = new AbortController(), { signal } = lifetime;
  let loseConfirmation = false;
  try {
    const a = await network.start('a', receiver => ({
      operations: receiver.operations,
      async *deliver(kind, message, hello, signal, bytes) {
        for await (const value of receiver.deliver(kind, message, hello, signal, bytes)) {
          if (message.method === 'workspaces.copyApply' && loseConfirmation) {
            loseConfirmation = false;
            throw localFailure('EFFECT_UNKNOWN', message.commandId);
          }
          yield value;
        }
      },
    }));
    const b = await network.start('b'), peer = await a.connect(b, signal);
    repository(b.files);
    const sourceDraft = join(b.files, 'draft.txt'), destinationDraft = join(a.files, 'checkout', 'draft.txt');
    writeFileSync(sourceDraft, 'first commit\n');
    writeFileSync(join(b.files, 'remove.txt'), 'tracked file\n');
    writeFileSync(join(b.files, 'untouched.txt'), 'clean indexed file\n');
    git(b.files, 'add', '.');
    git(b.files, 'commit', '-m', 'first');
    const first = git(b.files, 'rev-parse', 'HEAD');
    const list = () => peer.client.query(route(wire(b.peer.address, 'workspaces.list', address(b.peer.address)), 'Read'), signal) as Promise<WorkspaceListing>;
    const read = () => peer.client.query(route(wire(b.peer.address, 'workspaces.read', {
      location: address(b.peer.address, 'draft.txt'),
    }), 'Read'), signal) as Promise<WorkspaceFileContents>;
    const source = (await list()).revision!;
    writeFileSync(sourceDraft, 'selected first edit\n');
    writeFileSync(join(b.files, 'unselected.txt'), 'source only\n');
    const firstParams: TransferWorkspaceParams = { source, files: [(await read()).revision],
      destination: address(a.peer.address, 'checkout'), targetRef: 'refs/heads/handoff', removedPaths: ['remove.txt'] };
    const initial = wire(b.peer.address, 'workspaces.transfer', firstParams);
    expect(await peer.client.command(route(initial, 'Write'), signal)).toMatchObject({
      state: 'received', received: { commit: first }, chunks: [{ ready: true }, { ready: true }],
    });
    expect(readFileSync(destinationDraft, 'utf8')).toBe('selected first edit\n');
    expect(existsSync(join(a.files, 'checkout', 'remove.txt'))).toBe(false);
    expect(existsSync(join(a.files, 'checkout', 'unselected.txt'))).toBe(false);
    expect(git(join(a.files, 'checkout'), 'diff-files', '--name-only').split('\n')).toEqual(['draft.txt', 'remove.txt']);

    writeFileSync(sourceDraft, 'second commit\n');
    git(b.files, 'commit', '-m', 'second', '--', 'draft.txt');
    const second = git(b.files, 'rev-parse', 'HEAD');
    const next = (await list()).revision!;
    const secondParams = { ...firstParams, source: next, files: [], expectedTargetCommit: first };
    const update = wire(b.peer.address, 'workspaces.transfer', secondParams);
    const send = () => peer.client.command(route(update, 'Write'), signal);
    const targetIndex = join(a.files, 'checkout', '.git', 'index'), indexBeforeRefusal = readFileSync(targetIndex);
    await expect(send()).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(incoming(a.endpoint.instanceRoot)).toHaveLength(1);
    expect(git(join(a.files, 'checkout'), 'rev-parse', 'HEAD')).toBe(first);
    expect(readFileSync(destinationDraft, 'utf8')).toBe('selected first edit\n');
    expect(readFileSync(targetIndex)).toEqual(indexBeforeRefusal);

    git(join(a.files, 'checkout'), 'restore', '.');
    const index = readFileSync(join(b.files, '.git', 'index'));
    loseConfirmation = true;
    expect(await send()).toMatchObject({ state: 'transferring', reason: 'DESTINATION_CONFIRMATION_MISSING' });
    const retained = incoming(a.endpoint.instanceRoot);
    expect(retained).toHaveLength(2);
    expect(retained[1]).toMatchObject({ state: 'received', revision: { commit: second } });
    const recovered = await send() as WorkspaceTransferReceipt;
    expect(checkWorkspaceTransferReceipt({ commandId: update.commandId, params: secondParams }, recovered)).toBeUndefined();
    expect(recovered).toMatchObject({ state: 'received', received: retained[1].revision });
    expect(incoming(a.endpoint.instanceRoot)).toEqual(retained);
    expect(git(join(a.files, 'checkout'), 'rev-parse', 'HEAD')).toBe(second);
    expect(readFileSync(destinationDraft, 'utf8')).toBe('second commit\n');
    expect(readFileSync(join(b.files, '.git', 'index'))).toEqual(index);
  } finally { lifetime.abort(); await network.close(); }
}, 30_000);
