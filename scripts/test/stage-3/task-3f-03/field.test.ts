import { expect, it } from 'vitest';
import { branchOwner, budgetFailures, budgets, catalogDir, checkFieldResults, checkPerformance, inspectCatalog,
  initial } from '../../../test-field-regressions.mjs';
import { selectProjects } from '../../../test-common.mjs';

// Model the first delivery so later promotions do not invalidate these gate tests.
const rows = Object.entries(initial).flatMap(([status, ids]) => ids.split(' ').map(id => ({
  id, status, owner: id === 'U21' ? 'i18' : 'F08', source: 'fixture', operation: 'open', observed: 'missing',
  assertion: 'read back', d: 'reopen', f: { status: 'pending', evidence: null }, applicableFrom: 'baseline',
  b: status === 'enforced' ? { path: 'apps/engine/test/sample.test.ts', name: id } : null,
  ...(status === 'externalProductPending' && { product: { owner: 'product' } }),
})));
const quiet = () => {};
const catalog = (list = rows, owner = 'F03') => inspectCatalog(list, rows, owner, quiet);

it('keeps the same numbered set for docs, unrelated changes, one entry and rework', () => {
  const workspace = [{ dir: 'packages/example', name: 'example', dependencies: {} }];
  const paths = ['docs/note.md', 'packages/example/src/change.ts', catalogDir + '/U05.json'];
  for (const [index, path] of paths.entries()) {
    expect([...selectProjects([path], workspace).keys()]).toEqual(index === 1 ? ['packages/example'] : []);
    expect(catalog().fields.map(row => row.id)).toHaveLength(16);
  }
  expect([...selectProjects(['fixtures/example.json'], workspace).keys()]).toContain('apps/tree-proxy');
});

it('selects workspace tests for product inputs when the gate itself also changes', () => {
  const workspace = [
    { name: 'provider', dir: 'packages/provider', dependencies: {} },
    { name: 'consumer', dir: 'packages/consumer', dependencies: { provider: 'workspace:*' } },
    { name: 'other', dir: 'packages/other', dependencies: {} },
  ];
  const gate = ['scripts/test.mjs', 'scripts/test-common.mjs', 'scripts/test-field-regressions.mjs',
    'scripts/test/stage-3/task-3f-03/field.test.ts', 'scripts/test/slice-3f-03/field-probe.mjs',
    'scripts/test/slice-3f-03/gate.slice.test.ts', 'scripts/test-3f-performance.mjs'];
  const selected = (...files: string[]) => [...selectProjects([...gate, ...files], workspace).keys()].sort();
  expect(selected()).toEqual([]);
  expect(selected('packages/provider/src/index.ts')).toEqual(['packages/consumer', 'packages/provider']);
  const shared = selected('scripts/build.mjs');
  expect(shared).toEqual(expect.arrayContaining(['apps/tree-proxy', ...workspace.map(project => project.dir)]));
});

it('keeps outstanding owners visible, enforces their delivery window and requires product evidence', () => {
  expect(branchOwner('build/task-I18')).toBe('i18');
  expect(branchOwner('build/task-f04')).toBe('F04');
  expect(branchOwner('build/int2')).toBeUndefined();
  const messages: string[] = [];
  inspectCatalog(rows, rows, undefined, line => messages.push(line));
  expect(messages).toContainEqual(expect.stringMatching(/U21 pendingOwner i18/));
  expect(messages).toContainEqual(expect.stringMatching(/U07f externalProductPending.*待验/));
  expect(() => catalog(rows, 'i18')).toThrow(/U21/);
  expect(() => catalog(rows, 'F12')).toThrow(/U07f.*缺公开边界/);
  expect(() => catalog(rows.filter(row => row.id !== 'U05'))).toThrow(/U05 条目缺失/);
  const replace = (id, changes) => rows.map(row => row.id === id ? { ...row, ...changes } : row);
  expect(() => catalog(replace('U05', { status: 'pendingOwner' }))).toThrow(/U05 enforced 被降级/);
  const b = rows.find(row => row.id === 'U05').b;
  expect(() => catalog(replace('U21', { status: 'enforced', b }))).toThrow(/U21 缺旧版红/);
  expect(() => catalog(replace('U07f', { status: 'enforced', b }))).toThrow(/U07f 缺产品/);
  expect(catalog(replace('U07f', { b, proof: { red: 'old failure', green: 'candidate pass' } })).fields)
    .toContainEqual(expect.objectContaining({ id: 'U07f', status: 'externalProductPending' }));
});

it('checks each exact module and case result, including zero executed assertions', () => {
  const row = rows.find(row => row.id === 'U05');
  for (const [state, assertions, reason] of [['failed', 1, 'failed'], ['skipped', 0, 'skipped'], ['passed', 0, '零断言']]) {
    const result = new Map([[row.b.path, [{ name: row.b.name, state, assertions }]]]);
    expect(() => checkFieldResults([row], result, quiet)).toThrow(new RegExp(row.id + '.*' + reason));
  }
  expect(() => checkFieldResults([row], new Map(), quiet)).toThrow(/U05.*选中 0/);
});

it('records declared native platforms before selecting cases and still rejects a skip where applicable', () => {
  const messages: string[] = [];
  const native = rows.map(row => row.id === 'U05' ? { ...row, platforms: ['darwin'],
    b: { ...row.b!, fixture: 'macos-updater-xctest' } } : row);
  const on = (host: string) => inspectCatalog(native, rows, 'F03', line => messages.push(line), host).fields;
  const selected = on('darwin').find(row => row.id === 'U05')!;
  expect(selected.b.fixture).toBe('macos-updater-xctest');
  for (const host of ['win32', 'linux']) {
    expect(on(host).map(row => row.id)).not.toContain('U05');
    expect(messages).toContain('U05 B 不适用于 ' + host + ' · 登记平台 darwin');
  }
  const results = new Map([[selected.b.path, [{ name: selected.b.name, state: 'skipped', assertions: 0 }]]]);
  expect(() => checkFieldResults([selected], results, quiet)).toThrow(/U05.*skipped/);
  const wrong = native.map(row => row.id === 'U05' ? { ...row, platforms: ['linux'] } : row);
  expect(() => inspectCatalog(wrong, rows, 'F03', quiet, 'linux')).toThrow(/U05.*原生夹具/);
  const empty = native.map(row => row.id === 'U05' ? { ...row, platforms: [] } : row);
  expect(() => inspectCatalog(empty, rows, 'F03', quiet, 'darwin')).toThrow(/U05.*适用平台无效/);
});

it('reports both a segment and total above budget from controlled readings', () => {
  expect(budgetFailures(budgets)).toEqual([]);
  for (const [part, limit] of Object.entries(budgets)) {
    expect(budgetFailures({ ...budgets, [part]: limit + 0.001 })).toEqual([expect.stringContaining(part), 'B 总计超出 120 秒']);
  }
});

it('checks quick/confirm/slice counts, revisions, observations and exit states', () => {
  for (const mode of ['quick', 'confirm', 'slice']) {
    const batch = { coldMs: 300, hotMs: Array(mode === 'quick' ? 5 : 20).fill(100), p50Ms: 100, p99Ms: 100, maxMs: 100, eventsComplete: true };
    const reference = { revision: 'healthy', artifactDigest: 'a'.repeat(64), batches: Array(mode === 'quick' ? 1 : 3).fill(batch) };
    const sample = { ...reference, reference, revision: 'candidate', platform: process.platform, machine: 'sample', mode, durationMs: 1 };
    for (const [code, status] of ['passed', 'failed', 'pending'].entries()) {
      expect(checkPerformance({ ...sample, status }, sample, code)).toBe(code);
    }
    expect(() => checkPerformance({ ...sample, status: 'passed', revision: 'stale' }, sample, 0)).toThrow(/U03\/U14/);
    expect(() => checkPerformance({ ...sample, status: 'passed', batches: [] }, sample, 0)).toThrow(/U03\/U14/);
  }
});

it('activates the two numbered readings together without selecting an extra Vitest case', () => {
  const promote = id => ({ status: 'enforced', b: { path: 'scripts/test-3f-performance.mjs', name: id },
    proof: { red: 'old over limit', green: 'candidate fast' } });
  const enabled = ids => rows.map(row => ids.includes(row.id) ? { ...row, ...promote(row.id) } : row);
  expect(catalog().quick).toBe(false);
  expect(() => catalog(enabled(['U03']))).toThrow(/U03\/U14/);
  const ready = catalog(enabled(['U03', 'U14']));
  expect(ready.quick).toBe(true);
  expect(ready.fields.map(row => row.id)).toEqual(catalog().fields.map(row => row.id));
});
