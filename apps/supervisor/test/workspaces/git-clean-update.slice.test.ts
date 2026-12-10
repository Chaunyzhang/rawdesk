import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceListing } from '@rawdesk/contracts/work';
import { expect, it } from 'vitest';
import { address, git, repository, route, wire, workspaceNetwork } from '../stage-3/task-13/paired-workspaces.js';

it('updates a clean checkout twice in sequence without a manual Git index refresh', async () => {
  const network = workspaceNetwork(), lifetime = new AbortController(), { signal } = lifetime;
  try {
    const a = await network.start('a'), b = await network.start('b');
    const peer = await a.connect(b, signal);
    repository(b.files);
    const draft = join(b.files, 'draft.txt'), checkout = join(a.files, 'checkout');
    const source = address(b.peer.address), destination = address(a.peer.address, 'checkout');
    async function transfer(expectedTargetCommit?: string) {
      const { revision } = await peer.client.query(route(wire(b.peer.address, 'workspaces.list', source), 'Read'), signal) as WorkspaceListing;
      const update = wire(b.peer.address, 'workspaces.transfer', { source: revision!, destination, files: [],
        targetRef: 'refs/heads/handoff', ...(expectedTargetCommit && { expectedTargetCommit }) });
      return peer.client.command(route(update, 'Write'), signal);
    }

    writeFileSync(draft, 'first revision\n');
    git(b.files, 'add', '.');
    git(b.files, 'commit', '-m', 'first');
    const first = git(b.files, 'rev-parse', 'HEAD');
    expect(await transfer()).toMatchObject({ state: 'received', received: { commit: first } });
    expect(readFileSync(join(checkout, 'draft.txt'), 'utf8')).toBe('first revision\n');

    writeFileSync(draft, 'second revision\n');
    git(b.files, 'commit', '-am', 'second');
    const second = git(b.files, 'rev-parse', 'HEAD');
    expect(await transfer(first)).toMatchObject({ state: 'received', received: { commit: second } });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(second);
    expect(readFileSync(join(checkout, 'draft.txt'), 'utf8')).toBe('second revision\n');
    expect(git(checkout, 'diff-files', '--name-only')).toBe('');

    // Reproduce a clean checkout whose stat cache was cleared by an older holder.
    git(checkout, 'read-tree', second);
    expect(git(checkout, 'diff-files', '--name-only')).toBe('draft.txt');
    writeFileSync(draft, 'third revision\n');
    git(b.files, 'commit', '-am', 'third');
    const third = git(b.files, 'rev-parse', 'HEAD');
    expect(await transfer(second)).toMatchObject({ state: 'received', received: { commit: third } });
    expect(readFileSync(join(checkout, 'draft.txt'), 'utf8')).toBe('third revision\n');
  } finally { lifetime.abort(); await network.close(); }
}, 30_000);
