import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { operations } from '@rawdesk/contracts/devices/operations';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { SessionToken, TransferWorkspaceParams, WorkspaceLocation } from '@rawdesk/contracts/work';
import { exchangeFile, syncDirectory } from '@rawdesk/process-platform/files';
import { createWorkspaceTransfer } from '@rawdesk/system-integrations/git/transfer';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';
import { createSessionTools } from '../../../src/mcp/server.js';
import { cliWire } from '../../../src/runtime/readers.js';

const a = { deviceId: 'a', instanceId: 'source' }, b = { deviceId: 'b', instanceId: 'target' };
const root = (holder: InstanceAddress): WorkspaceLocation => ({ holder, rootId: 'docs', relativePath: '.' });
const at = (location: WorkspaceLocation, relativePath: string) => ({ ...location, relativePath });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, '.test-no-global-config') } }).trim();

function holder(temp: string, address: InstanceAddress) {
  const instanceRoot = join(temp, address.instanceId), contents = join(temp, address.deviceId);
  mkdirSync(instanceRoot);
  mkdirSync(contents);
  const create = () => createWorkspaceTransfer({ holder: address, instanceRoot, platform: { exchangeFile, syncDirectory },
    async resolve(ref) {
      const realPath = realpathSync.native(contents);
      const info = statSync(realPath, { bigint: true });
      return { realPath, identity: { workspace: ref, volumeId: String(info.dev), fileId: String(info.ino) } };
    } });
  return { create, contents, instanceRoot };
}

it('pins a Git checkout through restart, compares exact commits and copies only the selected work', async () => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'rawdesk-workspace-s3-13-')));
  const left = holder(temp, a), right = holder(temp, b);
  let source = left.create();
  const target = right.create();
  const signal = AbortSignal.timeout(4500);
  try {
    git(left.contents, 'init', '--initial-branch=main', '--template=');
    git(left.contents, 'config', 'user.email', 'fixture@example.invalid');
    git(left.contents, 'config', 'user.name', 'Fixture');
    writeFileSync(join(left.contents, 'draft.txt'), 'first\n');
    writeFileSync(join(left.contents, 'keep.txt'), 'unchanged base\n');
    writeFileSync(join(left.contents, 'remove.txt'), 'remove me\n');
    git(left.contents, 'add', '.');
    git(left.contents, 'commit', '-m', 'first');
    const first = git(left.contents, 'rev-parse', 'HEAD');
    writeFileSync(join(left.contents, 'draft.txt'), 'second\n');
    git(left.contents, 'commit', '-am', 'second');
    const second = git(left.contents, 'rev-parse', 'HEAD');
    const graph = await source.graph(root(a), signal);
    expect(graph.commits).toContainEqual({ commit: second, parents: [first], refs: ['refs/heads/main'] });
    expect((await source.diff({ repository: root(a), baseCommit: first, headCommit: second }, signal)).patch).toContain('-first\n+second');
    const listed = await source.list(root(a));
    expect(listed.revision).toMatchObject({ commit: second, location: root(a) });
    git(left.contents, 'commit', '--allow-empty', '-m', 'source HEAD moved after the pin');
    expect(git(left.contents, 'rev-parse', 'HEAD')).not.toBe(second);
    const location = at(root(a), 'draft.txt');
    const before = await source.files.read({ location });
    writeFileSync(join(left.contents, 'draft.txt'), 'selected working draft\n');
    writeFileSync(join(left.contents, 'keep.txt'), 'unselected staged draft\n');
    rmSync(join(left.contents, 'remove.txt'));
    git(left.contents, 'add', 'keep.txt');
    const index = readFileSync(join(left.contents, '.git', 'index'));
    const after = await source.files.read({ location });
    expect((await source.diff({ before: before.revision, after: after.revision })).patch).toContain('-second\n+selected working draft');
    source.close();
    source = left.create();
    const params: TransferWorkspaceParams = { source: listed.revision!, files: [after.revision], targetRef: 'refs/heads/handoff',
      removedPaths: ['remove.txt'], destination: root(b) };
    const pack = join(temp, 'pack'), overlay = join(temp, 'overlay');
    const file = join(temp, 'draft');
    await source.prepare(params, pack, signal, (_index, bytes) => writeFileSync(file, bytes));
    const received = await target.applyGit(params, [{ path: 'draft.txt', content: file }], pack, overlay, () => {}, signal);
    expect(received).toMatchObject({ commit: second, location: root(b) });
    expect(git(right.contents, 'rev-parse', 'HEAD')).toBe(second);
    expect(git(right.contents, 'show', 'HEAD:draft.txt')).toBe('second');
    expect(git(right.contents, 'diff', '--cached')).toBe('');
    expect(readFileSync(join(right.contents, 'draft.txt'), 'utf8')).toBe('selected working draft\n');
    expect(readFileSync(join(right.contents, 'keep.txt'), 'utf8')).toBe('unchanged base\n');
    expect(() => readFileSync(join(right.contents, 'remove.txt'))).toThrow(/ENOENT/);
    expect(readFileSync(join(left.contents, '.git', 'index'))).toEqual(index);
    expect(readFileSync(join(left.contents, 'draft.txt'), 'utf8')).toBe('selected working draft\n');
    await expect(target.applyGit({ ...params, expectedTargetCommit: first }, [], pack, overlay, () => {}, signal))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    expect(git(right.contents, 'rev-parse', 'HEAD')).toBe(second);
    const alternate = { ...params, targetRef: 'refs/rawdesk/handoff', destination: at(root(b), 'alternate') };
    await target.applyGit(alternate, [{ path: 'draft.txt', content: file }], pack, overlay, () => {}, signal);
    expect(git(join(right.contents, 'alternate'), 'rev-parse', 'HEAD', alternate.targetRef).split('\n')).toEqual([second, second]);
  } finally { source.close(); target.close(); rmSync(temp, { recursive: true, force: true }); }
});

it('uses local-clone objects with unreadable protected descendants and reads a full patch larger than one MiB', async () => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'rawdesk-workspace-s3-13-')));
  const sourceRoot = holder(temp, a), cloneRoot = holder(temp, b);
  const clone = cloneRoot.create();
  const unreadable = join(cloneRoot.instanceRoot, 'unreadable');
  try {
    mkdirSync(unreadable);
    if (process.platform !== 'win32') chmodSync(unreadable, 0o000);
    git(sourceRoot.contents, 'init', '--initial-branch=main', '--template=');
    git(sourceRoot.contents, 'config', 'user.email', 'fixture@example.invalid');
    git(sourceRoot.contents, 'config', 'user.name', 'Fixture');
    writeFileSync(join(sourceRoot.contents, 'draft.txt'), 'first\n');
    git(sourceRoot.contents, 'add', '.');
    git(sourceRoot.contents, 'commit', '-m', 'first');
    const first = git(sourceRoot.contents, 'rev-parse', 'HEAD');
    const body = 'long line\n'.repeat(105_000) + 'last line\n';
    writeFileSync(join(sourceRoot.contents, 'draft.txt'), body);
    git(sourceRoot.contents, 'commit', '-am', 'second');
    const second = git(sourceRoot.contents, 'rev-parse', 'HEAD');
    git(temp, 'clone', '--local', sourceRoot.contents, cloneRoot.contents);
    const object = join(cloneRoot.contents, '.git', 'objects', second.slice(0, 2), second.slice(2));
    expect(statSync(object).nlink).toBeGreaterThan(1);
    const listed = await clone.list(root(b));
    expect(listed.revision?.commit).toBe(second);
    expect((await clone.graph(root(b))).commits).toContainEqual({ commit: second, parents: [first], refs: expect.arrayContaining(['refs/heads/main']) });
    const difference = await clone.diff({ repository: root(b), baseCommit: first, headCommit: second });
    expect(difference.patch.length).toBeGreaterThan(1_048_576);
    expect(difference.patch.endsWith('+last line\n')).toBe(true);
    const pack = join(temp, 'pack');
    await clone.prepare({ source: listed.revision!, destination: root(a), files: [], targetRef: 'refs/heads/copy' },
      pack, new AbortController().signal);
    expect(readFileSync(pack).subarray(0, 4).toString('ascii')).toBe('PACK');
    const alias = join(cloneRoot.contents, '.git', 'objects', 'protected-dir');
    symlinkSync(cloneRoot.instanceRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(clone.list(root(b))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    if (process.platform !== 'win32') {
      rmSync(alias);
      const protectedObject = join(cloneRoot.instanceRoot, 'protected-object');
      writeFileSync(protectedObject, 'private fixture');
      rmSync(object);
      symlinkSync(protectedObject, object, 'file');
      await expect(clone.list(root(b))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    }
  } finally {
    if (process.platform !== 'win32') chmodSync(unreadable, 0o700);
    clone.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

it('rechecks protected source and destination aliases even with a valid historical file revision', async () => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'rawdesk-workspace-s3-13-')));
  const left = holder(temp, a), right = holder(temp, b);
  const source = left.create(), target = right.create();
  try {
    const mark = join(left.instanceRoot, 'private.txt'), path = join(left.contents, 'chapter.txt');
    writeFileSync(mark, 'private evidence');
    writeFileSync(path, 'selected text');
    const location = at(root(a), 'chapter.txt');
    const { revision: file } = await source.files.read({ location });
    const { revision } = await source.list(root(a));
    const params = { source: revision!, files: [file], destination: root(b) };
    rmSync(path);
    if (process.platform === 'win32') linkSync(mark, path);
    else symlinkSync(mark, path, 'file');
    const signal = new AbortController().signal;
    await expect(source.prepare(params, undefined, signal)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    const page = await source.files.find({ under: root(a), query: 'private evidence', match: 'content' });
    expect(page.entries).toEqual([]);
    if (process.platform === 'win32') linkSync(mark, join(right.contents, 'chapter.txt'));
    else symlinkSync(mark, join(right.contents, 'chapter.txt'), 'file');
    await expect(target.applyFiles(root(b), [{ path: 'chapter.txt', content: mark }], 'copy', () => {}))
      .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(readFileSync(mark, 'utf8')).toBe('private evidence');
  } finally { source.close(); target.close(); rmSync(temp, { recursive: true, force: true }); }
});

it('preserves the remote holder for H-26 and keeps the Git graph and unrelated commands behind their existing guards', async () => {
  const company = { ...a, companyId: 'studio' };
  const request = (method: string, params: Record<string, unknown>): WireCommandEnvelope =>
    ({ commandId: 'call', method, target: b, protocolMajor: 1, params });
  const find = request('workspaces.find', { under: root(b), match: 'name', query: 'draft' });
  const outer = { ...find, method: 'session.query', target: company, params: { secret: 'test', command: find } };
  expect(cliWire(outer)).toBe(true);
  const graph = request('workspaces.gitGraph', root(b));
  expect(cliWire({ ...outer, params: { ...outer.params, command: graph } })).toBe(false);
  const session = { role: { ...company, roleId: 'editor' }, execution: a, occupancyGeneration: 1 } as SessionToken;
  const tools = createSessionTools([{ operations, getValidator }], new Map([
    [find.method, async (wire, caller) => [wire.target, caller.session.role.companyId]],
    [graph.method, async () => { throw new Error('owner-only'); }],
  ]));
  expect(await tools.call(find, session)).toEqual([b, 'studio']);
  await expect(tools.call(graph, session)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const writer = companyTransactions(db, company);
    const proposed = request('workspaces.transfer', {});
    const actor = { principal: 'owner' as const, subjectId: 'owner', source: a, sourceGeneration: 1 };
    const apply = () => ({ commandId: 'call', status: 'applied' as const, result: {}, commitSequence: 1 });
    expect(writer.commit(proposed, actor, apply)).toMatchObject({ status: 'applied' });
    expect(writer.commit({ ...proposed, target: { ...b, companyId: 'wrong' } }, actor, apply))
      .toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
    expect(writer.commit({ ...proposed, method: 'conversation.send' }, actor, apply))
      .toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  } finally { db.close(); }
});
