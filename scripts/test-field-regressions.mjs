import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { platform } from 'node:os';

export const catalogDir = 'fixtures/field-regressions';
export const dispatchSlice = 'apps/supervisor/test/slice-ichain/chain.test.ts';
export const budgets = { common: 10, selected: 20, field: 10, summary: 5 };

// The first delivery has no catalog in its Git base. After that, the base
// supplies the same floor for every newly registered ID and every promotion.
export const initial = {
  enforced: 'U04a U04b U05 U07a U07c U07d U08 U09 U10 U11 U13 U15 U17 U18 U19b U20',
  pendingOwner: 'U01 U02 U03 U06a U06b U06c U07b U12 U14 U16 U19a U21',
  externalProductPending: 'U07f U07g',
};

export function branchOwner(branch) {
  const task = branch.match(/(?:^|\/)task-(f\d+|i\d+)$/i)?.[1];
  if (task) return task[0].toLowerCase() === 'f' ? task.toUpperCase() : task.toLowerCase();
}

export function catalogAt(root, tree) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const files = git(['ls-tree', '--name-only', '-r', tree, '--', catalogDir]).trim().split('\n');
  return files.filter(path => path.endsWith('.json')).map(path => JSON.parse(git(['show', tree + ':' + path])));
}

export function readCatalog(root) {
  if (!existsSync(join(root, catalogDir))) return [];
  return readdirSync(join(root, catalogDir)).filter(path => path.endsWith('.json')).sort().map(path => {
    try {
      const row = JSON.parse(readFileSync(join(root, catalogDir, path), 'utf8'));
      if (!/^U\d+[a-z]?$/.test(row.id) || path !== row.id + '.json') throw Error('编号与文件名不符');
      return row;
    } catch (error) { throw Error(path + ': ' + error.message); }
  });
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export function inspectCatalog(rows, previous, owner, log = console.log, host = platform()) {
  const errors = [];
  const byId = new Map(rows.map(row => [row.id, row]));
  const baseline = Object.entries(initial).flatMap(([status, ids]) => ids.split(' ').map(id => ({ id, status })));
  for (const old of [...baseline, ...previous]) {
    const row = byId.get(old.id);
    if (!row) errors.push(old.id + ' 条目缺失');
    else if (old.status === 'enforced' && row.status !== old.status) errors.push(old.id + ' enforced 被降级');
    else if (old.owner && old.owner !== row.owner) errors.push(old.id + ' 责任单被改写');
    else if (old.b && !row.b) errors.push(old.id + ' 已登记的断言缺失');
    else if (old.status === 'externalProductPending' && row.status === 'pendingOwner') errors.push(old.id + ' 产品待验被移除');
  }
  const seenCases = new Map();
  const closed = owner === 'F12' || (previous.length > 0 && previous.every(entry => entry.status !== 'pendingOwner'));
  if (closed && !byId.has('U22')) errors.push('U22 条目缺失');
  for (const row of rows) {
    const { id, owner: responsible, status, b } = row;
    const fail = message => errors.push(id + ' ' + message);
    if (![row.operation, row.observed, row.source, row.assertion, row.d, row.applicableFrom, row.f?.status, responsible].every(nonempty)
      || !Object.hasOwn(row.f ?? {}, 'evidence') || !Object.hasOwn(initial, status)) fail('登记字段缺失或状态无效');
    if (closed && !nonempty(row.f?.required)) fail('缺 F 核验要求');
    if (status === 'pendingOwner') {
      if (b !== null) fail('pendingOwner 的 B 定位应为空，认领时随断言升态');
      log(id + ' pendingOwner ' + responsible + ' · ' + row.assertion);
      if (owner === responsible || owner === 'F12') fail(responsible + ' 交付仍缺 B 断言');
    }
    const old = previous.find(entry => entry.id === id) ?? baseline.find(entry => entry.id === id);
    if (status === 'externalProductPending' || old?.status === 'externalProductPending' || old?.product || row.product) {
      if (!nonempty(row.product?.owner)) fail('缺产品负责人');
      if (status === 'externalProductPending') {
        log(id + ' externalProductPending · ' + responsible + ' / ' + row.product?.owner + ' · 产品回证待验');
        if (!b && (owner === responsible || owner === 'F12')) fail('缺公开边界断言');
      } else if (!nonempty(row.product?.revision) || !nonempty(row.product?.caseName) || row.product?.result !== 'passed') {
        fail('缺产品版本、用例或通过回证');
      }
    }
    if (status === 'enforced' || b) {
      if (!nonempty(b?.name) || !nonempty(b?.path)) fail('B 路径或用例名缺失');
      else if (!/^(apps|packages)\/[\w./-]+\/test\/[\w./-]+\.test\.tsx?$/.test(b.path) ||
        b.path.split('/').includes('..') || /\.(slice|stage)\.test\./.test(b.path) || b.path === dispatchSlice) fail('不是 B 层入口 ' + b.path);
      if (closed && nonempty(b?.path) && nonempty(b?.name)) {
        const key = b.path + '\0' + b.name;
        if (seenCases.has(key)) fail('B 断言与 ' + seenCases.get(key) + ' 重复');
        else seenCases.set(key, id);
      }
    }
    if (row.platforms !== undefined && (!b || !Array.isArray(row.platforms) ||
      row.platforms.length === 0 || new Set(row.platforms).size !== row.platforms.length ||
      row.platforms.some(platform => !['darwin', 'win32', 'linux'].includes(platform)))) {
      fail('B 适用平台无效');
    }
    if (b?.fixture !== undefined && (b.fixture !== 'macos-updater-xctest' ||
      row.platforms?.length !== 1 || row.platforms[0] !== 'darwin')) fail('B 原生夹具与适用平台不符');
    if ((status === 'enforced' && old?.status !== 'enforced') || (b && old?.status === 'externalProductPending' && !old.b) ||
      (closed && (status === 'enforced' || (status === 'externalProductPending' && b)))) {
      if (![row.proof?.red, row.proof?.green].every(nonempty)) fail('缺旧版红、新版绿的版本和证据');
    }
  }
  if (errors.length) throw Error([...new Set(errors)].join('\n'));
  const fields = rows.filter(row => row.b && row.status !== 'pendingOwner').filter(row => {
    if (!row.platforms || row.platforms.includes(host)) return true;
    log(row.id + ' B 不适用于 ' + host + ' · 登记平台 ' + row.platforms.join(', '));
    return false;
  });
  if (closed) {
    const counts = { enforced: 0, pendingOwner: 0, externalProductPending: 0 };
    for (const row of rows) counts[row.status]++;
    log('现场清单收口统计 enforced=' + counts.enforced + ' pendingOwner=' + counts.pendingOwner +
      ' externalProductPending=' + counts.externalProductPending + ' · ' + host + ' 实选B=' + fields.length);
  }
  return { fields };
}

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function fieldSpecification(spec, path, cases) {
  // Vitest filters space-separated suite names. Result matching below uses
  // the exact reported module and the full suite > case name.
  const titles = cases.map(({ name }) => escapeRegex(name.replaceAll(' > ', ' ')));
  const testNamePattern = new RegExp('^(?:' + escapeRegex(path) + ' )?(?:' + titles.join('|') + ')$');
  return spec.project.createSpecification(spec.moduleId, { testNamePattern });
}

export function recordCases(results, path, mod) {
  const tests = [...mod.children.allTests()].map(test => ({
    name: test.fullName, state: test.result().state, assertions: test.meta().fieldAssertions,
  }));
  results.set(path, tests);
  return tests.filter(test => ['passed', 'failed'].includes(test.state)).length;
}

export function checkFieldResults(fields, results, log = console.log) {
  const missing = [];
  let completed = 0;
  for (const { id, b } of fields) {
    const hits = (results.get(b.path) ?? []).filter(test => test.name === b.name);
    if (hits.length === 1 && ['passed', 'failed'].includes(hits[0].state)) completed++;
    let reason;
    if (hits.length !== 1) reason = '选中 ' + hits.length;
    else if (hits[0].state !== 'passed') reason = hits[0].state;
    else if (!(hits[0].assertions > 0)) reason = '零断言';
    const label = id + ' ' + b.path + ' > ' + b.name;
    if (reason) missing.push(label + ' · ' + reason);
    else log(label + ' · passed (' + hits[0].assertions + ')');
  }
  log('现场 B 登记 ' + fields.length + '，实际完成 ' + completed + '，通过 ' + (fields.length - missing.length) + '，缺失/失败 ' + missing.length);
  if (missing.length) throw Error(missing.join('\n'));
}

export function budgetFailures(seconds) {
  const errors = Object.entries(budgets).filter(([part, limit]) => seconds[part] > limit)
    .map(([part, limit]) => part + ' 超出 ' + limit + ' 秒');
  const total = Object.values(budgets).reduce((a, b) => a + b, 0);
  if (Object.values(seconds).reduce((a, b) => a + b, 0) > total) errors.push('B 总计超出 ' + total + ' 秒');
  return errors;
}
