import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { createPathGuard } from '../../src/files/guard.js';
import { FileJournal } from '../../src/files/journal.js';
import { stageArea } from '../../src/files/staging.js';

async function fixture(run: (root: string, data: string) => void | Promise<void>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-file-guard-')));
  try {
    const data = join(root, 'instances', 'test');
    mkdirSync(data, { recursive: true });
    await run(root, data);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

it('reserves an absent protected name through the canonical parent before creation', () => fixture((root, data) => {
  const alias = join(root, 'alias'), workspace = join(root, 'work');
  mkdirSync(workspace);
  symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const guard = createPathGuard(data, [join(alias, 'vault')], undefined, true);
  const dir = guard.open(workspace);
  try {
    const name = process.platform === 'linux' ? 'vault' : 'VAULT';
    expect(() => guard.entry(dir, name)).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(() => guard.candidate(join(workspace, name))).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(existsSync(join(workspace, name))).toBe(false);
  } finally { dir.close(); }
}));

it('returns the same denial for existing and missing descendants of a protected directory', () => fixture((root, data) => {
  const zone = join(root, 'private'), alias = join(root, 'alias');
  mkdirSync(zone);
  writeFileSync(join(zone, 'fixture'), '');
  symlinkSync(zone, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const guard = createPathGuard(data, [zone], undefined, true);
  for (const path of [join(alias, 'fixture'), join(alias, 'absent'), join(alias, 'absent', 'child')]) {
    expect(() => guard.open(path)).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
  }
}));

it('validates a Windows directory without opening a directory descriptor', () => fixture(async (root, data) => {
  const dir = join(root, 'public'), store = join(data, 'workspace-files');
  mkdirSync(dir);
  const guard = createPathGuard(data, [], undefined, true);
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
    const parent = guard.open(dir);
    try {
      expect(parent.fd).toBeUndefined();
      const area = stageArea(store, parent, false, true);
      try {
        expect(area.fd).toBeUndefined();
        const staged = await area.write('stage', Buffer.from('draft'), 0o600);
        expect(await area.remove('stage', [staged.id])).toBe(true);
      } finally { await area.close(); }
      renameSync(dir, join(root, 'moved'));
      mkdirSync(dir);
      expect(() => parent.verify()).toThrowError(expect.objectContaining({ code: 'WRITE_CONFLICT' }));
    } finally { parent.close(); }
  } finally { Object.defineProperty(process, 'platform', original); }
}));

it.runIf(process.platform !== 'win32')('cleans the staged inode in its original directory after the parent name moves', () => fixture(async (root, data) => {
  const original = join(root, 'drafts'), moved = join(root, 'moved');
  mkdirSync(original);
  const parent = createPathGuard(data, [], undefined, true).open(original);
  const area = stageArea(data, parent, true, true);
  try {
    const staged = await area.write('stage', Buffer.from('new'), 0o600);
    renameSync(original, moved);
    mkdirSync(original);
    writeFileSync(join(original, 'stage'), 'other');
    expect(await area.remove('stage', [staged.id])).toBe(true);
    expect(existsSync(join(moved, 'stage'))).toBe(false);
    expect(existsSync(join(original, 'stage'))).toBe(true);
  } finally { await area.close(); parent.close(); }
}));

it('enforces full durability pragmas when skipSync keeps its default false value', () => fixture((root, data) => {
  const zone = join(root, 'private'), work = join(root, 'work');
  mkdirSync(zone);
  mkdirSync(work);
  const sqls: string[] = [];
  const origExec = DatabaseSync.prototype.exec;
  const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
    sqls.push(sql);
    return origExec.call(this, sql);
  });
  let dir: ReturnType<typeof createPathGuard>['open'] extends (...a: never[]) => infer R ? R | undefined : undefined;
  let journal: FileJournal | undefined;
  try {
    const guard = createPathGuard(data, [zone]);
    dir = guard.open(work);
    journal = new FileJournal(join(data, 'workspace-files'));
    expect(existsSync(join(data, 'workspace-files', 'protected-identities.sqlite'))).toBe(true);
    expect(() => guard.open(zone)).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(journal.watermark()).toBe(0);
    const pragmaSqls = sqls.filter(sql => sql.includes('PRAGMA synchronous='));
    expect(pragmaSqls).toHaveLength(3);
    for (const sql of pragmaSqls) {
      expect(sql).toContain('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;');
      expect(sql).not.toContain('PRAGMA synchronous=OFF');
    }
  } finally {
    spy.mockRestore();
    journal?.close();
    dir?.close();
  }
}));
