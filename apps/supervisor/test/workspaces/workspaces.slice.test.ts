import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { connectLocal } from '@rawdesk/device-transport/local';
import { expect, it } from 'vitest';
import { git, repository } from '../stage-3/task-13/paired-workspaces.js';
import { pair, wire, withInstances } from '../stage-3/slice-5/instances.js';

it('compares and hands off selected drafts and commits on the named holder', () => withInstances('executor', async (a, b) => {
  await pair(a, b);
  const engine = await connectLocal(a.endpoint);
  const query = engine.query as (w: WireCommandEnvelope) => Promise<any>;
  const command = engine.command as (w: WireCommandEnvelope) => Promise<any>;
  const source = { holder: b.address, rootId: 'docs', relativePath: '.' };
  const destination = { holder: a.address, rootId: 'docs', relativePath: '.' };
  const draft = join(b.workspace, 'draft.txt'), location = { ...source, relativePath: 'draft.txt' };
  writeFileSync(draft, 'source text\n');
  writeFileSync(join(b.workspace, 'unselected.txt'), 'unselected');
  const found = await a.cli(['workspaces', 'find',
    '--instance', a.id, '--target', JSON.stringify(b.address),
    '--params', JSON.stringify({ under: source, query: 'source text', match: 'content' })]);
  expect(found.entries).toMatchObject([{ location }]);
  const { revision: before, parent } = await query(wire(b.address, 'workspaces.read', { location }));
  const newLocation = { ...source, relativePath: 'copy.txt' };
  const created = await command(wire(b.address, 'workspaces.write', { location: newLocation, parent,
    writeMode: 'create', bytesBase64: Buffer.from('new text\n').toString('base64') }));
  expect(created.result.state).toBe('written');
  const after = created.result.current;
  expect((await query(wire(b.address, 'workspaces.diff', { before, after }))).patch).toContain('-source text\n+new text');
  const { revision } = await query(wire(b.address, 'workspaces.list', source));
  const transfer = wire(b.address, 'workspaces.transfer', { source: revision, destination, files: [after] });
  const receipt = await command(transfer);
  expect(receipt.result).toMatchObject({ state: 'received', received: { location: destination } });
  expect((await command(transfer)).result).toEqual(receipt.result);
  expect(readFileSync(join(a.workspace, 'copy.txt'), 'utf8')).toBe('new text\n');
  const retained = await query(wire(b.address, 'workspaces.read', { location: newLocation }));
  expect(retained.revision).toEqual(after);
  expect(Buffer.from(retained.bytesBase64, 'base64').toString()).toBe('new text\n');
  expect(readFileSync(draft, 'utf8')).toBe('source text\n');
  expect(existsSync(join(a.workspace, 'unselected.txt'))).toBe(false);
  expect(existsSync(join(b.endpoint.instanceRoot, 'worlds'))).toBe(false);
  await expect(query(wire(b.address, 'organization.read'))).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  const client2 = await connectLocal(a.endpoint);
  const secondRead = await (client2.query as typeof query)(wire(b.address, 'workspaces.read', { location }));
  expect(secondRead.revision).toEqual(before);
  const writes = [command, client2.command as typeof command];
  const drafts = ['client one', 'client two'];
  const edits = await Promise.all(writes.map((send, i) => send(wire(b.address, 'workspaces.write', {
    location, base: before, parent, writeMode: 'replace', bytesBase64: Buffer.from(drafts[i]!).toString('base64'),
  }))));
  // On a filesystem without safe exchange each writer receives its own preserved proposal.
  const conflicts = edits.filter(edit => edit.result.state === 'conflict');
  const written = edits.filter(edit => edit.result.state === 'written');
  expect(conflicts.length).toBeGreaterThan(0);
  if (process.platform === 'darwin') expect(written).toHaveLength(1);
  for (const { result } of conflicts) {
    expect(result.current).toEqual(written[0]?.result.current ?? before);
    expect(result.proposed.digest).not.toBe(result.current.digest);
  }
  for (const [index, { result }] of edits.entries()) {
    expect(['written', 'conflict']).toContain(result.state);
    const revision = result.state === 'written' ? result.current : result.proposed;
    const contents = await query(wire(b.address, 'workspaces.read', { revision }));
    expect(Buffer.from(contents.bytesBase64, 'base64').toString()).toBe(drafts[index]);
  }

  const protectedDirectory = join(a.endpoint.instanceRoot, 'private-fixture');
  mkdirSync(protectedDirectory);
  symlinkSync(protectedDirectory, join(a.workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const refused = wire(b.address, 'workspaces.transfer', { source: revision, files: [after],
    destination: { ...destination, relativePath: 'alias' } });
  await expect(command(refused)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(existsSync(join(protectedDirectory, 'copy.txt'))).toBe(false);

  const exportPath = join(b.workspace, 'outgoing'), protectedSource = join(b.endpoint.instanceRoot, 'private-fixture');
  mkdirSync(exportPath);
  mkdirSync(protectedSource);
  writeFileSync(join(exportPath, 'page.txt'), 'selected text');
  writeFileSync(join(protectedSource, 'page.txt'), 'protected fixture');
  const exportRoot = { ...source, relativePath: 'outgoing' };
  const exportRevision = (await query(wire(b.address, 'workspaces.list', exportRoot))).revision;
  const page = (await query(wire(b.address, 'workspaces.read', { location: { ...source, relativePath: 'outgoing/page.txt' } }))).revision;
  renameSync(exportPath, exportPath + '-saved');
  symlinkSync(protectedSource, exportPath, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(command(wire(b.address, 'workspaces.transfer', { source: exportRevision, files: [page], destination })))
    .rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(existsSync(join(a.workspace, 'page.txt'))).toBe(false);

  const checkout = join(b.workspace, 'project'), target = join(a.workspace, 'received');
  mkdirSync(checkout);
  repository(checkout);
  const file = join(checkout, 'story.txt');
  writeFileSync(file, 'original line\n');
  git(checkout, 'add', 'story.txt');
  git(checkout, 'commit', '-m', 'original');
  const baseCommit = git(checkout, 'rev-parse', 'HEAD');
  writeFileSync(file, 'revised line\n');
  git(checkout, 'commit', '-am', 'revision');
  const headCommit = git(checkout, 'rev-parse', 'HEAD');
  const project = { ...source, relativePath: 'project' };
  const commits = { repository: project, baseCommit, headCommit };
  const difference = await query(wire(b.address, 'workspaces.diff', commits));
  expect(difference.commits).toEqual(commits);
  expect(difference.patch).toContain('-original line\n+revised line');
  writeFileSync(file, 'uncommitted draft\n');
  writeFileSync(join(checkout, 'private-note.txt'), 'leave on B');
  const story = { ...source, relativePath: 'project/story.txt' };
  const selected = (await query(wire(b.address, 'workspaces.read', { location: story }))).revision;
  const snapshot = (await query(wire(b.address, 'workspaces.list', project))).revision;
  expect(snapshot.commit).toBe(headCommit);
  const index = readFileSync(join(checkout, '.git', 'index'));
  const to = { ...destination, relativePath: 'received' };
  const moved = await command(wire(b.address, 'workspaces.transfer', { source: snapshot, destination: to,
    files: [selected], targetRef: 'refs/heads/handoff' }));
  expect(moved.result).toMatchObject({ state: 'received', received: { commit: headCommit, location: to } });
  for (const dir of [checkout, target]) {
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(headCommit);
    expect(git(dir, 'rev-parse', 'HEAD^')).toBe(baseCommit);
    expect(git(dir, 'show', 'HEAD:story.txt')).toBe('revised line');
    expect(readFileSync(join(dir, 'story.txt'), 'utf8')).toBe('uncommitted draft\n');
  }
  expect((await query(wire(b.address, 'workspaces.read', { revision: selected }))).bytesBase64)
    .toBe(Buffer.from('uncommitted draft\n').toString('base64'));
  expect(readFileSync(join(checkout, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(checkout, 'private-note.txt'), 'utf8')).toBe('leave on B');
  expect(existsSync(join(target, 'private-note.txt'))).toBe(false);
}), 29_000);
