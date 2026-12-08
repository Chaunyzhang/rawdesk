import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { configDefaults } from 'vitest/config';
import { createVitest, startVitest } from 'vitest/node';
import { activeProjects, buildTestFixtures, buildTypeScript, cargo, root, run } from './build.mjs';
import { commonChecks, commonTests, selectProjects } from './test-common.mjs';

import { budgetFailures, budgets, catalogAt, catalogDir, checkFieldResults, dispatchSlice, inspectCatalog,
  branchOwner, fieldSpecification, readCatalog, recordCases, runQuickPerformance } from './test-field-regressions.mjs';

const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const proxy = 'apps/tree-proxy';
const stageTests = '**/*.stage.test.ts';
const sliceTests = '**/*.slice.test.ts';
const pattern = dir => dir + '/test/**/*.{test,spec}.{ts,tsx}';

function changedFiles(tree) {
  return [
    git(['diff', '--name-only', '--no-renames', '-z', tree, '--']),
    git(['ls-files', '--others', '--exclude-standard', '-z']),
  ].join('').split('\0').filter(Boolean);
}

function workspaceProjects() {
  const listing = execFileSync('pnpm', ['list', '--recursive', '--depth=-1', '--json'], { cwd: root, encoding: 'utf8' });
  return JSON.parse(listing)
    .filter(p => p.path !== root && existsSync(join(p.path, 'package.json')))
    .map(p => {
      const manifest = JSON.parse(readFileSync(join(p.path, 'package.json'), 'utf8'));
      return { ...p, dir: relative(root, p.path).split(sep).join('/'),
        dependencies: Object.assign({}, manifest.dependencies, manifest.devDependencies,
          manifest.optionalDependencies, manifest.peerDependencies) };
    }).filter(p => p.dir);
}

const localProof = 'scripts/test/stage-3/task-3f-03/field.test.ts';
const portable = path => relative(root, path).split(sep).join('/');


async function staticChecks() {
  for (const [program, args] of commonChecks) {
    await new Promise((done, reject) => {
      const child = spawn(program, args, { cwd: root, stdio: 'inherit' });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? done() : reject(Error(program + ' ' + args.join(' ') + ' exited ' + code)));
    });
  }
}

async function runB(values) {
  const times = Object.fromEntries(Object.keys(budgets).map(key => [key, 0]));
  const errors = [];
  async function timed(part, action) {
    const started = performance.now();
    try { return await action(); }
    finally { times[part] += (performance.now() - started) / 1000; }
  }
  let ctx;
  let exitCode = 0;
  try {
    const { projects, selected, fields, quick, revision } = await timed('summary', () => {
      const tree = git(['rev-parse', '--verify', '--end-of-options', values.changed + '^{tree}']).trim();
      const files = changedFiles(tree);
      const selected = selectProjects(files, workspaceProjects());
      console.log('Selected projects for ' + values.changed + ':');
      for (const [dir, why] of selected) console.log('  ' + dir + ' · ' + [...why].join(', '));
      console.log('Field registry changes: ' + (files.filter(path => path.startsWith(catalogDir + '/')).join(', ') || 'none'));
      const branch = git(['branch', '--show-current']).trim();
      const onBranch = branchOwner(branch);
      if (onBranch && values.owner && values.owner !== onBranch) throw Error('责任单与分支不符 ' + onBranch);
      const owner = onBranch ?? values.owner;
      const catalog = inspectCatalog(readCatalog(root), catalogAt(root, tree), owner);
      const revision = git(['rev-parse', 'HEAD']).trim();
      console.log('B revision=' + revision + ' platform=' + process.platform + ' owner=' + (owner ?? '—'));
      return { projects: activeProjects(), selected, ...catalog, revision };
    });
    if (!values.built) buildTypeScript(projects);
    // pnpm build does not make test fixtures, so --built still needs them here.
    if (fields.some(row => row.b.fixture === 'macos-updater-xctest') ||
      [proxy, 'apps/supervisor', 'packages/system-integrations'].some(dir => selected.has(dir))) buildTestFixtures();

    const results = new Map();
    const cases = {};
    for (const { b } of fields) (cases[b.path] ??= []).push(b);
    const commonSet = new Set([...commonTests, localProof]);
    const dirs = projects.map(portable).filter(dir => selected.has(dir));
    const groups = { common: [], selected: [], field: [] };
    await timed('summary', async () => {
      ctx = await createVitest('test', {
        root, run: true, watch: false,
        include: [...commonSet, ...dirs.map(pattern), ...fields.map(row => row.b.path)],
        exclude: [...configDefaults.exclude, stageTests, sliceTests, dispatchSlice],
        setupFiles: [join(root, catalogDir, 'assertion-count.mjs')], provide: { fieldRoot: root, fieldCases: cases },
      });
      await ctx.init();
      for (const spec of await ctx.globTestSpecifications()) {
        const path = portable(spec.moduleId);
        if (commonSet.has(path)) groups.common.push(spec);
        else if (dirs.some(dir => path.startsWith(dir + '/'))) groups.selected.push(spec);
        else {
          groups.field.push(fieldSpecification(spec, path, cases[path]));
        }
      }
      for (const path of commonSet) if (!groups.common.some(spec => portable(spec.moduleId) === path)) {
        errors.push('常跑文件未选中 ' + path);
      }
    });

    for (const part of ['common', 'selected', 'field']) {
      await timed(part, async () => {
        // Static checks can use the time while the mailbox and replay tests run.
        const checks = part === 'common' ? staticChecks().catch(error => errors.push(error.message)) : undefined;
        try {
          const specs = groups[part];
          if (specs.length) {
            const run = await ctx.runTestSpecifications(specs);
            let completed = 0;
            const paths = new Set(specs.map(spec => spec.moduleId));
            const modules = run.testModules.filter(mod => paths.has(mod.moduleId));
            for (const mod of modules) {
              completed += recordCases(results, portable(mod.moduleId), mod);
              if (!mod.ok()) errors.push(portable(mod.moduleId) + ' failed');
            }
            if (run.unhandledErrors.length || modules.length !== specs.length) errors.push(part + ' 测试进程未正常完成');
            console.log(part + ' files=' + specs.length + ' completedCases=' + completed);
          }
        } finally { await checks; }
        if (part === 'selected' && selected.has(proxy)) cargo('test');
      }).catch(error => errors.push(part + ' ' + error.message));
    }
    await timed('summary', () => checkFieldResults(fields, results)).catch(error => errors.push(error.message));
    if (quick) {
      exitCode = await timed('quick', () => runQuickPerformance(root, { revision,
        artifact: values.artifact ?? root, output: values.output }));
    }
  } catch (error) { errors.push(error.message); }
  finally {
    if (ctx) await timed('summary', () => ctx.close());
    console.log('B seconds (' + process.platform + ') ' + JSON.stringify(Object.fromEntries(
      Object.entries(times).map(([part, seconds]) => [part, Number(seconds.toFixed(3))]))) +
      ' total=' + Object.values(times).reduce((a, b) => a + b, 0).toFixed(3));
  }
  for (const warning of budgetFailures(times)) console.warn('B 耗时告警 · ' + warning);
  if (errors.length) throw Error(errors.join('\n'));
  return exitCode;
}

async function main() {
  const { values } = parseArgs({ options: {
    changed: { type: 'string' }, built: { type: 'boolean' }, stage: { type: 'boolean' }, common: { type: 'boolean' },
    owner: { type: 'string' }, artifact: { type: 'string' }, output: { type: 'string' },
  } });
  const { changed, built, stage, common } = values;
  if (Number(changed !== undefined) + Number(!!stage) + Number(!!common) > 1) {
    throw Error('Choose one of --changed <base>, --common or --stage.');
  }
  if (changed !== undefined) {
    const code = await runB(values);
    if (code) process.exitCode = code;
    return;
  }
  const projects = activeProjects();
  const full = !stage && !common;
  if (!built) buildTypeScript(projects);
  if (full) buildTestFixtures();
  if (!stage) for (const [program, args] of commonChecks) run(program, args);
  const include = stage ? projects.map(dir => portable(dir) + '/test/' + stageTests)
    : common ? [...commonTests, localProof] : [...projects.map(dir => pattern(portable(dir))), localProof, 'scripts/test/slice-3f-03/*.slice.test.ts'];
  const exclude = [...configDefaults.exclude, ...(stage ? [] : [stageTests])];
  const vitest = options => startVitest('test', [], { root, run: true, watch: false, ...options });
  if (full && !process.env.VITEST_MAX_WORKERS) {
    // Without VITEST_MAX_WORKERS Vitest uses one worker per core, less one. Logic files keep that default; files that
    // start engines, hosts and proxies (*.slice.test.ts and test/slice-*/) then run on 2 workers, the
    // count every pipeline gate uses for slices on a shared 15-core Mac. One per core overloads the machine.
    await vitest({ include, exclude: [...exclude, sliceTests, '**/slice-*/**'] });
    await vitest({ include: [...projects.flatMap(dir => [portable(dir) + '/test/' + sliceTests,
      portable(dir) + '/test/**/slice-*/**/*.{test,spec}.{ts,tsx}']),
      'scripts/test/slice-3f-03/*.slice.test.ts'], exclude, maxWorkers: 2 });
  } else await vitest({ include, exclude });
  if (!process.exitCode && full) cargo('test');
}

if (import.meta.main) await main();
