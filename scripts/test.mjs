import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { configDefaults } from 'vitest/config';
import { createVitest, startVitest } from 'vitest/node';
import { activeProjects, buildTestFixtures, buildTypeScript, cargo, root, run } from './build.mjs';
import {
  allPureLogicTests, buildReverseImportGraph, commonChecks, commonTests, isDocFile, isPureLogicTest,
  isRootBuildConfig, isStageTest, isWorkspaceTestFile, mailboxSliceTest, selectProjects,
} from './test-common.mjs';
import {
  budgetFailures, budgets, catalogAt, catalogDir, checkFieldResults, dispatchSlice, inspectCatalog,
  branchOwner, fieldSpecification, readCatalog, recordCases, runQuickPerformance,
} from './test-field-regressions.mjs';

const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const proxy = 'apps/tree-proxy';
const stageTests = '**/*.stage.test.ts';
const sliceTests = '**/*.slice.test.ts';
const pattern = dir => dir + '/test/**/*.{test,spec}.{ts,tsx}';
const localProof = 'scripts/test/stage-3/task-3f-03/field.test.ts';
const portable = path => relative(root, path).split(sep).join('/');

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
      return {
        ...p,
        dir: relative(root, p.path).split(sep).join('/'),
        dependencies: Object.assign(
          {},
          manifest.dependencies,
          manifest.devDependencies,
          manifest.optionalDependencies,
          manifest.peerDependencies,
        ),
      };
    }).filter(p => p.dir);
}

function parseProofArgs(proofValues, projectDirs) {
  const proofs = [];
  for (const raw of proofValues ?? []) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const normalized = (isAbsolute(trimmed) ? relative(root, trimmed) : trimmed).split(sep).join('/').replace(/^\.\//, '');
      if (!existsSync(join(root, normalized))) throw Error('证明表点名的测试不存在 ' + trimmed);
      if (!isWorkspaceTestFile(normalized, projectDirs)) throw Error('证明表点名的路径不是测试文件 ' + trimmed);
      if (isStageTest(normalized)) throw Error('阶段验收测试请用 --stage 运行 ' + trimmed);
      proofs.push(normalized);
    }
  }
  return [...new Set(proofs)];
}

function reachableFiles(reverse, seed) {
  const seen = new Set([seed]);
  const queue = [seed];
  for (const current of queue) {
    for (const importer of reverse.get(current) ?? []) {
      if (!seen.has(importer)) {
        seen.add(importer);
        queue.push(importer);
      }
    }
  }
  return seen;
}

function selectGateTests({ files, proofs, workspace, projectDirs, commonSet, fields, noSlice }) {
  const entries = new Map();
  const entry = path => {
    let record = entries.get(path);
    if (!record) {
      record = { common: false, proof: false, changed: false, imported: new Set(), rootConfig: new Set(), projectWhy: new Set(), fieldIds: [] };
      entries.set(path, record);
    }
    return record;
  };

  for (const path of commonSet) entry(path).common = true;
  for (const { id, b } of fields) entry(b.path).fieldIds.push(id);

  let runCargo = false;
  let needsFixtures = fields.some(row => row.b.fixture === 'macos-updater-xctest');
  const selectedSet = new Set();

  if (noSlice) {
    const selected = selectProjects(files, workspace);
    console.log('Selected projects (C --no-slice):');
    for (const [dir, why] of selected) console.log('  ' + dir + ' · ' + [...why].join(', '));
    const dirs = projectDirs.filter(dir => selected.has(dir));
    for (const testFile of allPureLogicTests(root, projectDirs)) {
      const ownerDir = dirs.find(dir => testFile.startsWith(dir + '/'));
      if (!ownerDir) continue;
      selectedSet.add(testFile);
      for (const why of selected.get(ownerDir) ?? []) entry(testFile).projectWhy.add(ownerDir + ': ' + why);
    }
    runCargo = selected.has(proxy);
    if (runCargo || ['apps/supervisor', 'packages/system-integrations', 'packages/contracts'].some(dir => selected.has(dir))) {
      needsFixtures = true;
    }
  } else {
    for (const path of proofs) {
      entry(path).proof = true;
      selectedSet.add(path);
    }
    const rootConfigs = files.filter(isRootBuildConfig);
    const docsOnly = !rootConfigs.length && !proofs.length && files.length > 0 && files.every(isDocFile);
    runCargo = files.some(file => file.startsWith(proxy + '/'));

    if (!docsOnly) {
      for (const file of files) {
        if (isWorkspaceTestFile(file, projectDirs) && !isStageTest(file) && existsSync(join(root, file))) {
          entry(file).changed = true;
          selectedSet.add(file);
        }
      }
      if (rootConfigs.length) {
        for (const testFile of allPureLogicTests(root, projectDirs)) {
          selectedSet.add(testFile);
          for (const cfg of rootConfigs) entry(testFile).rootConfig.add(cfg);
        }
        needsFixtures = true;
      } else {
        const { reverse, codeFiles } = buildReverseImportGraph(root, workspace);
        const codeSet = new Set(codeFiles);
        for (const file of files) {
          if (isWorkspaceTestFile(file, projectDirs) || file.startsWith(catalogDir + '/') || !existsSync(join(root, file))) continue;
          if (!codeSet.has(file) && !file.endsWith('.json') && !file.endsWith('.sql')) continue;
          for (const dep of reachableFiles(reverse, file)) {
            if (!isPureLogicTest(dep, projectDirs)) continue;
            entry(dep).imported.add(file);
            selectedSet.add(dep);
          }
        }
        if (!needsFixtures) {
          const fixtureConsumers = reachableFiles(reverse, 'scripts/build.mjs');
          for (const testFile of entries.keys()) {
            if (fixtureConsumers.has(testFile)) {
              needsFixtures = true;
              break;
            }
          }
        }
      }
    }
  }

  return { entries, selectedSet, runCargo, needsFixtures };
}

function formatSelectionReasons(info) {
  const tags = [];
  if (info.proof) tags.push('证明表点名');
  if (info.changed) tags.push('本次改到');
  if (info.imported.size) tags.push('导入了 ' + [...info.imported].sort().join(', '));
  if (info.rootConfig.size) tags.push('根配置改动 (' + [...info.rootConfig].sort().join(', ') + ')');
  if (info.projectWhy.size) tags.push('包依赖 (' + [...info.projectWhy].sort().join(', ') + ')');
  if (info.common) tags.push('常跑集');
  if (info.fieldIds.length) tags.push('现场断言 (' + info.fieldIds.join(', ') + ')');
  return tags;
}

function logSelectedFiles(entries, runCargo) {
  const counts = { proof: 0, changed: 0, imported: 0, rootConfig: 0, project: 0, common: 0, fieldOnly: 0, fieldAll: 0 };
  console.log('Selected test files:');
  for (const [path, info] of [...entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    console.log('  ' + path + ' · ' + formatSelectionReasons(info).join(' / '));
    if (info.proof) counts.proof++;
    if (info.changed) counts.changed++;
    if (info.imported.size) counts.imported++;
    if (info.rootConfig.size) counts.rootConfig++;
    if (info.projectWhy.size) counts.project++;
    if (info.common) counts.common++;
    if (info.fieldIds.length) {
      counts.fieldAll++;
      if (!info.common && !info.proof && !info.changed && !info.imported.size && !info.rootConfig.size && !info.projectWhy.size) {
        counts.fieldOnly++;
      }
    }
  }
  if (runCargo) console.log('  ' + proxy + ' · 本次改到 (cargo test)');
  console.log(
    'Selected summary: total=' + entries.size +
    ' 证明表点名=' + counts.proof +
    ' 本次改到=' + counts.changed +
    ' 导入关联=' + counts.imported +
    (counts.rootConfig ? ' 根配置全选=' + counts.rootConfig : '') +
    (counts.project ? ' 包依赖=' + counts.project : '') +
    ' 常跑集=' + counts.common +
    ' 现场断言(仅回归)=' + counts.fieldOnly +
    ' (含重合现场共 ' + counts.fieldAll + ' 个文件)',
  );
}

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
  const noSlice = Boolean(values['no-slice']);
  try {
    const commonSet = new Set([...commonTests, localProof]);
    const { projects, fields, quick, revision, selectedSet, runCargo, needsFixtures } = await timed('summary', () => {
      const tree = git(['rev-parse', '--verify', '--end-of-options', values.changed + '^{tree}']).trim();
      const files = changedFiles(tree);
      const workspace = workspaceProjects();
      const projectList = activeProjects();
      const projectDirs = projectList.map(portable);
      const proofs = parseProofArgs(values.proof, projectDirs);
      console.log('Field registry changes: ' + (files.filter(path => path.startsWith(catalogDir + '/')).join(', ') || 'none'));
      const branch = git(['branch', '--show-current']).trim();
      const onBranch = branchOwner(branch);
      if (onBranch && values.owner && values.owner !== onBranch) throw Error('责任单与分支不符 ' + onBranch);
      const owner = onBranch ?? values.owner;
      const catalog = inspectCatalog(readCatalog(root), catalogAt(root, tree), owner);
      const revision = git(['rev-parse', 'HEAD']).trim();
      console.log((noSlice ? 'C' : 'B') + ' revision=' + revision + ' platform=' + process.platform + ' owner=' + (owner ?? '—'));
      const selection = selectGateTests({ files, proofs, workspace, projectDirs, commonSet, fields: catalog.fields, noSlice });
      logSelectedFiles(selection.entries, selection.runCargo);
      return { projects: projectList, ...catalog, revision, ...selection };
    });
    if (!values.built) buildTypeScript(projects);
    // pnpm build does not make test fixtures, so --built still needs them here when selected tests or field entries use them.
    if (needsFixtures) buildTestFixtures();

    const results = new Map();
    const cases = {};
    for (const { b } of fields) (cases[b.path] ??= []).push(b);
    const groups = { common: [], selected: [], field: [] };
    await timed('summary', async () => {
      ctx = await createVitest('test', {
        root, run: true, watch: false,
        include: [...new Set([...commonSet, ...selectedSet, ...fields.map(row => row.b.path)])],
        exclude: [...configDefaults.exclude, stageTests, ...(noSlice ? [sliceTests, dispatchSlice, mailboxSliceTest] : [])],
        setupFiles: [join(root, catalogDir, 'assertion-count.mjs')], provide: { fieldRoot: root, fieldCases: cases },
      });
      await ctx.init();
      for (const spec of await ctx.globTestSpecifications()) {
        const path = portable(spec.moduleId);
        if (commonSet.has(path)) groups.common.push(spec);
        else if (selectedSet.has(path)) groups.selected.push(spec);
        else if (cases[path]) groups.field.push(fieldSpecification(spec, path, cases[path]));
      }
      for (const path of commonSet) if (!groups.common.some(spec => portable(spec.moduleId) === path)) {
        errors.push('常跑文件未选中 ' + path);
      }
      for (const path of selectedSet) {
        if (!commonSet.has(path) && !groups.selected.some(spec => portable(spec.moduleId) === path)) {
          errors.push('选中文件未匹配 ' + path);
        }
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
        if (part === 'selected' && runCargo) cargo('test');
      }).catch(error => errors.push(part + ' ' + error.message));
    }
    await timed('summary', () => checkFieldResults(fields, results)).catch(error => errors.push(error.message));
    if (quick && !noSlice) {
      exitCode = await timed('quick', () => runQuickPerformance(root, { revision,
        artifact: values.artifact ?? root, output: values.output }));
    }
  } catch (error) { errors.push(error.message); }
  finally {
    if (ctx) await timed('summary', () => ctx.close());
    console.log((noSlice ? 'C' : 'B') + ' seconds (' + process.platform + ') ' + JSON.stringify(Object.fromEntries(
      Object.entries(times).map(([part, seconds]) => [part, Number(seconds.toFixed(3))]))) +
      ' total=' + Object.values(times).reduce((a, b) => a + b, 0).toFixed(3));
  }
  for (const warning of budgetFailures(times)) console.warn((noSlice ? 'C' : 'B') + ' 耗时告警 · ' + warning);
  if (errors.length) throw Error(errors.join('\n'));
  return exitCode;
}

async function main() {
  const { values } = parseArgs({ options: {
    changed: { type: 'string' }, built: { type: 'boolean' }, stage: { type: 'boolean' }, common: { type: 'boolean' },
    'no-slice': { type: 'boolean' }, proof: { type: 'string', multiple: true },
    owner: { type: 'string' }, artifact: { type: 'string' }, output: { type: 'string' },
  } });
  const { changed, built, stage, common } = values;
  if (Number(changed !== undefined) + Number(!!stage) + Number(!!common) > 1) {
    throw Error('Choose one of --changed <base>, --common or --stage.');
  }
  if (values['no-slice'] && changed === undefined) throw Error('--no-slice requires --changed <base>.');
  if (values['no-slice'] && values.proof?.length) throw Error('--no-slice cannot be combined with --proof.');
  if (changed === undefined && values.proof?.length) throw Error('--proof requires --changed <base>.');
  if (changed !== undefined) {
    const code = await runB(values);
    if (code) process.exitCode = code;
    return;
  }
  const projects = activeProjects();
  const full = !stage && !common;
  if (!built) buildTypeScript(projects);
  if (full) buildTestFixtures();
  if (!stage && !common) for (const [program, args] of commonChecks) run(program, args);
  const include = stage ? projects.map(dir => portable(dir) + '/test/' + stageTests)
    : common ? [...commonTests, localProof] : [...projects.map(dir => pattern(portable(dir))), localProof, 'scripts/test/slice-3f-03/*.slice.test.ts'];
  const exclude = [...configDefaults.exclude, ...(stage ? [] : [stageTests])];
  const vitest = options => startVitest('test', [], { root, run: true, watch: false, ...options });
  let checkError;
  const checks = common ? staticChecks().catch(error => { checkError = error; }) : undefined;
  if (full && !process.env.VITEST_MAX_WORKERS) {
    // Without VITEST_MAX_WORKERS Vitest uses one worker per core, less one. Logic files keep that default; files that
    // start engines, hosts and proxies (*.slice.test.ts and test/slice-*/) then run on 2 workers, the
    // count every pipeline gate uses for slices on a shared 15-core Mac. One per core overloads the machine.
    await vitest({ include, exclude: [...exclude, sliceTests, '**/slice-*/**'] });
    await vitest({ include: [...projects.flatMap(dir => [portable(dir) + '/test/' + sliceTests,
      portable(dir) + '/test/**/slice-*/**/*.{test,spec}.{ts,tsx}']),
      'scripts/test/slice-3f-03/*.slice.test.ts'], exclude, maxWorkers: 2 });
  } else await vitest({ include, exclude });
  if (checks) {
    await checks;
    if (checkError) throw checkError;
  }
  if (!process.exitCode && full) cargo('test');
}

if (import.meta.main) await main();
