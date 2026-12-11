import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { configDefaults } from 'vitest/config';
import { BaseSequencer, createVitest, startVitest } from 'vitest/node';
import { activeProjects, buildTestFixtures, buildTypeScript, cargo, cargoAsync, fixtureNames, root, run } from './build.mjs';
import {
  allPureLogicTests, buildReverseImportGraph, commonChecks, commonTests, isDocFile, isProcessSliceTest,
  isPureLogicTest, isRootBuildConfig, isStageTest, isWorkspaceTestFile, mailboxSliceTest, selectProjects,
} from './test-common.mjs';
import {
  budgetFailures, budgets, catalogAt, catalogDir, checkFieldResults, dispatchSlice, inspectCatalog,
  branchOwner, fieldSpecification, readCatalog, recordCases,
} from './test-field-regressions.mjs';

const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const proxy = 'apps/tree-proxy';
const stageTests = '**/*.stage.test.ts';
const sliceTests = '**/*.slice.test.ts';
const pattern = dir => dir + '/test/**/*.{test,spec}.{ts,tsx}';
const isCargoInput = path => /\.rs$/.test(path) || /(?:^|\/)Cargo\.(?:toml|lock)$/.test(path);
const skipOwnerFallback = path => isCargoInput(path) ||
  /(?:^|\/)src\/.*\.tsx?$/.test(path) || /^packages\/contracts\/generated\/.*\.tsx?$/.test(path);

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

const localProof = 'scripts/test/field-regressions/field.test.ts';
const portable = path => relative(root, path).split(sep).join('/');

function parseProofArgs(proofValues) {
  const proofs = [];
  for (const raw of proofValues ?? []) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) proofs.push((isAbsolute(trimmed) ? relative(root, trimmed) : trimmed).split(sep).join('/').replace(/^\.\//, ''));
    }
  }
  return [...new Set(proofs)];
}

function ownerProjectDir(file, projectDirs) {
  const matched = projectDirs.filter(dir => file.startsWith(dir + '/')).sort((a, b) => b.length - a.length)[0];
  if (matched) return matched;
  if (file.startsWith('plugins/template-company/') && projectDirs.includes('plugins/template-runner')) {
    return 'plugins/template-runner';
  }
}

// 选中的测试和它们引到的测试辅助文件里点名了哪些夹具：只准备这些（老板 12-10「不要把复杂性从测试转移到构建」）
function fixturesUsedBy(paths, projectDirs) {
  const names = new Set();
  const seen = new Set();
  const queue = [...paths];
  const reference = /['"`]((?:\.{1,2}\/|(?:apps|packages|plugins|scripts)\/|test\/)[^'"`\n]+?)['"`]/g;
  const isFile = path => existsSync(join(root, path)) && statSync(join(root, path)).isFile();
  for (const file of queue) {
    if (seen.has(file) || !isFile(file)) continue;
    seen.add(file);
    const source = readFileSync(join(root, file), 'utf8');
    for (const name of fixtureNames) if (source.includes("'" + name + "'")) names.add(name);
    if (source.includes('updaterTest(')) names.add('updater-tests');
    for (const [, raw] of source.matchAll(reference)) {
      const bases = raw.startsWith('.') ? [posix.join(posix.dirname(file), raw)]
        : raw.startsWith('test/') ? projectDirs.map(dir => dir + '/' + raw) : [raw];
      for (const base of bases) {
        for (const path of [base, base.replace(/\.js$/, '.ts'), base + '.ts']) {
          if (path.includes('/test/') && !seen.has(path) && isFile(path)) queue.push(path);
        }
      }
    }
  }
  return names;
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
      record = {
        common: false, proof: false, changed: false, imported: new Set(),
        ownerFallback: false, rootConfig: new Set(), projectWhy: new Set(), fieldIds: [],
      };
      entries.set(path, record);
    }
    return record;
  };

  for (const path of commonSet) entry(path).common = true;

  let cargoFiles = [];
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
    if (selected.has(proxy)) cargoFiles = [proxy];
  } else {
    for (const path of proofs) {
      entry(path).proof = true;
      selectedSet.add(path);
    }
    const rootConfigs = files.filter(isRootBuildConfig);
    const docsOnly = !rootConfigs.length && !proofs.length && files.length > 0 && files.every(isDocFile);
    cargoFiles = files.filter(isCargoInput);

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
      } else {
        const { reverse } = buildReverseImportGraph(root, workspace);
        let pureLogic;
        for (const file of files) {
          if (isWorkspaceTestFile(file, projectDirs) || file.startsWith(catalogDir + '/') || isDocFile(file)) continue;
          let hits = 0;
          for (const dep of reachableFiles(reverse, file)) {
            if (!isPureLogicTest(dep, projectDirs)) continue;
            entry(dep).imported.add(file);
            selectedSet.add(dep);
            hits++;
          }
          if (!hits && !skipOwnerFallback(file)) {
            const ownerDir = ownerProjectDir(file, projectDirs);
            if (ownerDir) {
              pureLogic ??= allPureLogicTests(root, projectDirs);
              for (const testFile of pureLogic) {
                if (!testFile.startsWith(ownerDir + '/')) continue;
                entry(testFile).ownerFallback = true;
                selectedSet.add(testFile);
              }
            }
          }
        }
      }
    }
  }

  for (const { id, b } of fields) if (selectedSet.has(b.path)) entry(b.path).fieldIds.push(id);
  return { entries, selectedSet, runCargo: cargoFiles.length > 0, cargoFiles };
}

function formatSelectionReasons(info) {
  const tags = [];
  if (info.proof) tags.push('证明表点名');
  if (info.changed) tags.push('本次改到');
  if (info.imported.size) tags.push('导入了 ' + [...info.imported].sort().join(', '));
  if (info.ownerFallback) tags.push('所在包（无导入者）');
  if (info.rootConfig.size) tags.push('根配置改动 (' + [...info.rootConfig].sort().join(', ') + ')');
  if (info.projectWhy.size) tags.push('包依赖 (' + [...info.projectWhy].sort().join(', ') + ')');
  if (info.common) tags.push('常跑集');
  if (info.fieldIds.length) tags.push('现场断言 (' + info.fieldIds.join(', ') + ')');
  return tags;
}

function logSelectedFiles(entries, cargoFiles) {
  const counts = {
    proof: 0, changed: 0, imported: 0, ownerFallback: 0,
    rootConfig: 0, project: 0, common: 0, fieldOnly: 0, fieldAll: 0,
  };
  console.log('Selected test files:');
  for (const [path, info] of [...entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    console.log('  ' + path + ' · ' + formatSelectionReasons(info).join(' / '));
    if (info.proof) counts.proof++;
    if (info.changed) counts.changed++;
    if (info.imported.size) counts.imported++;
    if (info.ownerFallback) counts.ownerFallback++;
    if (info.rootConfig.size) counts.rootConfig++;
    if (info.projectWhy.size) counts.project++;
    if (info.common) counts.common++;
    if (info.fieldIds.length) {
      counts.fieldAll++;
      if (!info.common && !info.proof && !info.changed && !info.imported.size &&
          !info.ownerFallback && !info.rootConfig.size && !info.projectWhy.size) {
        counts.fieldOnly++;
      }
    }
  }
  if (cargoFiles.length) {
    console.log('  ' + proxy + ' · ' + (cargoFiles[0] === proxy ? '包依赖' : '改动了 ' + cargoFiles.join(', ')) + ' (cargo test)');
  }
  console.log(
    'Selected summary: total=' + entries.size +
    ' 证明表点名=' + counts.proof +
    ' 本次改到=' + counts.changed +
    ' 导入关联=' + counts.imported +
    (counts.ownerFallback ? ' 所在包（无导入者）=' + counts.ownerFallback : '') +
    (counts.rootConfig ? ' 根配置全选=' + counts.rootConfig : '') +
    (counts.project ? ' 包依赖=' + counts.project : '') +
    ' 常跑集=' + counts.common +
    ' 现场断言(仅回归)=' + counts.fieldOnly +
    ' (含重合现场共 ' + counts.fieldAll + ' 个文件)',
  );
}

const heavyLogicHints = new Map([
  ['apps/supervisor/test/performance/small-db-proofs.test.ts', 1105],
  ['apps/engine/test/attachments/upload.test.ts', 890],
  ['apps/engine/test/runtime/build-handoff.test.ts', 850],
  ['apps/engine/test/attachments/attachments.test.ts', 835],
  ['packages/sqlite-store/test/inbox/mail-read.test.ts', 680],
  ['apps/driver-host/test/sessions/form-disconnect.test.ts', 670],
  ['apps/engine/test/handoff/summary.test.ts', 620],
  ['packages/system-integrations/test/files/file-exchange.test.ts', 605],
  ['packages/command-runtime/test/mailbox/peer-mail.test.ts', 570],
  ['apps/supervisor/test/hosts/process-identity.test.ts', 545],
  ['apps/supervisor/test/workspaces/workspace-files.test.ts', 510],
  ['packages/system-integrations/test/worktrees/worktree-holder.test.ts', 500],
  ['apps/supervisor/test/hosts/executor-rpc.test.ts', 495],
  ['packages/system-integrations/test/files/files.test.ts', 475],
  ['apps/engine/test/remote/peer-round.test.ts', 470],
  ['apps/engine/test/mailbox/peer-mail.test.ts', 465],
  ['apps/supervisor/test/pairing/trust.test.ts', 460],
  ['apps/engine/test/reads/round-history.test.ts', 440],
  ['apps/supervisor/test/install/first-install.test.ts', 410],
  ['apps/supervisor/test/delivery/pending-and-dedupe.test.ts', 400],
  ['apps/engine/test/wakeups/triggers.test.ts', 385],
  ['apps/engine/test/organization/organization.test.ts', 370],
  ['apps/supervisor/test/performance/scheduling-and-load.test.ts', 365],
  ['packages/command-runtime/test/approvals/managed-action.test.ts', 360],
  ['apps/engine/test/assignments/final-reader-wiring.test.ts', 345],
  ['apps/engine/test/mailbox/intervene.test.ts', 335],
  ['apps/engine/test/handoff/hand-over.test.ts', 330],
  ['apps/engine/test/handoff/summary-room-placement.test.ts', 330],
  ['apps/engine/test/handoff/peer-placement.test.ts', 325],
  ['apps/supervisor/test/hosts/peer-admission.test.ts', 315],
  ['apps/engine/test/performance/first-page-and-delivery-work.test.ts', 315],
  ['apps/supervisor/test/capacity/allocation.test.ts', 315],
  ['apps/engine/test/mailbox/peer-mail-recovery.test.ts', 310],
  ['apps/engine/test/approvals/owner-ask.test.ts', 310],
  ['apps/engine/test/reads/mailbox-pagination-and-stream.test.ts', 290],
  ['apps/supervisor/test/attachments/attachments-and-release.test.ts', 280],
  ['packages/search-views/test/activity/role-activity.test.ts', 265],
  ['apps/supervisor/test/approvals/subagent-hooks.test.ts', 265],
  ['packages/sqlite-store/test/transactions/transaction.test.ts', 250],
  ['apps/engine/test/organization/role-upfront-tools.test.ts', 240],
  ['apps/engine/test/mailbox/unsent-streak.test.ts', 235],
  ['apps/engine/test/reads/reconciliation-blind-and-drafts.test.ts', 230],
  ['packages/sqlite-store/test/collaboration/collaboration.test.ts', 230],
  ['apps/engine/test/rounds/peer-receipt-defer.test.ts', 230],
  ['packages/sqlite-store/test/activity/read-path-bounded.test.ts', 225],
  ['apps/engine/test/mailbox/peer-mail-cancellation.test.ts', 215],
  ['apps/engine/test/rounds/open-recovery.test.ts', 215],
  ['apps/engine/test/mailbox/terminal-reply.test.ts', 215],
  ['apps/engine/test/organization/skills.test.ts', 210],
  ['apps/engine/test/reads/inbox-and-system-bounded.test.ts', 210],
  ['packages/diagnostics/test/timing/delivery-timing.test.ts', 205],
  ['packages/sqlite-store/test/collection/peer-letters.test.ts', 200],
]);

function ensureCompileCache() {
  if (process.env.NODE_COMPILE_CACHE) return;
  const cacheDir = join(tmpdir(), 'rawdesk-vitest-compile-cache');
  mkdirSync(cacheDir, { recursive: true });
  process.env.NODE_COMPILE_CACHE = cacheDir;
}

function classifyLogicProjects(files, setupFiles, exclude, maxWorkers) {
  const sourceCache = new Map();
  const readSource = file => {
    let text = sourceCache.get(file);
    if (text !== undefined) return text;
    try { text = readFileSync(file, 'utf8'); } catch { text = ''; }
    sourceCache.set(file, text);
    return text;
  };
  const testClosureText = entry => {
    const seen = new Set();
    const stack = [resolve(root, entry)];
    let combined = '';
    while (stack.length) {
      const file = stack.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const text = readSource(file);
      combined += '\n' + text;
      const dir = dirnameRelative(file);
      for (const match of text.matchAll(/['"`]((?:\.{1,2}\/|test\/)[^'"`\n]+?)['"`]/g)) {
        const raw = match[1];
        if (!raw.startsWith('.')) continue;
        const base = resolve(dir, raw);
        for (const candidate of [base, base.replace(/\.js$/, '.ts'), base + '.ts']) {
          if (existsSync(candidate) && portable(candidate).includes('/test/')) stack.push(candidate);
        }
      }
    }
    return combined;
  };
  function dirnameRelative(file) {
    const i = file.lastIndexOf(sep);
    return i >= 0 ? file.slice(0, i) : root;
  }

  const isoForks = new Set();
  const envForks = new Set();
  const isoThreads = new Set();
  for (const rel of files) {
    const text = testClosureText(rel);
    const needsForks = rel.endsWith('receipt-index.test.ts');
    const needsEnv = /\bvi\.(stubEnv|unstubAllEnvs)\b/.test(text);
    const needsMockIso = /\bvi\.(mock|doMock|unmock|resetModules|importActual|stubGlobal|unstubAllGlobals)\b/.test(text)
      || rel === 'packages/contracts/test/validation/validation.test.ts';
    if (needsForks || (needsEnv && needsMockIso)) isoForks.add(rel);
    else if (needsEnv) envForks.add(rel);
    else if (needsMockIso) isoThreads.add(rel);
  }

  class LptSequencer extends BaseSequencer {
    async sort(specs) {
      return [...specs].sort((a, b) => {
        const ra = portable(a.moduleId);
        const rb = portable(b.moduleId);
        const ha = heavyLogicHints.get(ra) ?? (ra.startsWith('apps/') ? 100 : 10);
        const hb = heavyLogicHints.get(rb) ?? (rb.startsWith('apps/') ? 100 : 10);
        if (ha !== hb) return hb - ha;
        return ra.localeCompare(rb);
      });
    }
  }

  const workerOption = maxWorkers !== undefined ? { maxWorkers } : {};
  const projectConfig = (name, include, pool, isolate) => ({
    test: { name, include, exclude, pool, isolate, setupFiles, ...workerOption, sequence: { sequencer: LptSequencer } },
    esbuild: { sourcemap: false, target: 'node24' },
  });
  const list = files;
  const isoForkFiles = list.filter(f => isoForks.has(f));
  const envForkFiles = list.filter(f => envForks.has(f));
  const isoThreadFiles = list.filter(f => isoThreads.has(f));
  const cleanFiles = list.filter(f => !isoForks.has(f) && !envForks.has(f) && !isoThreads.has(f));
  return [
    isoForkFiles.length && projectConfig('iso-forks', isoForkFiles, 'forks', true),
    envForkFiles.length && projectConfig('env-forks', envForkFiles, 'forks', false),
    isoThreadFiles.length && projectConfig('iso-threads', isoThreadFiles, 'threads', true),
    cleanFiles.length && projectConfig('clean', cleanFiles, 'threads', false),
  ].filter(Boolean);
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

function collectModules(run, specs, part, results, errors) {
  let completed = 0;
  const paths = new Set(specs.map(spec => spec.moduleId));
  const modules = run.testModules.filter(mod => paths.has(mod.moduleId));
  for (const mod of modules) {
    completed += recordCases(results, portable(mod.moduleId), mod);
    if (!mod.ok()) errors.push(portable(mod.moduleId) + ' failed');
  }
  if (run.unhandledErrors.length || modules.length !== specs.length) errors.push(part + ' 测试进程未正常完成');
  return completed;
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
  const noSlice = Boolean(values['no-slice']);
  try {
    const commonSet = new Set([...commonTests, localProof]);
    const { projects, fields, selectedSet, runCargo, fixtureNeeds } = await timed('summary', () => {
      const tree = git(['rev-parse', '--verify', '--end-of-options', values.changed + '^{tree}']).trim();
      const files = changedFiles(tree);
      const workspace = workspaceProjects();
      const projectList = activeProjects();
      const projectDirs = projectList.map(portable);
      const proofs = parseProofArgs(values.proof);
      console.log('Field registry changes: ' + (files.filter(path => path.startsWith(catalogDir + '/')).join(', ') || 'none'));
      const branch = git(['branch', '--show-current']).trim();
      const onBranch = branchOwner(branch);
      if (onBranch && values.owner && values.owner !== onBranch) throw Error('责任单与分支不符 ' + onBranch);
      const owner = onBranch ?? values.owner;
      const catalog = inspectCatalog(readCatalog(root), catalogAt(root, tree), owner);
      const revision = git(['rev-parse', 'HEAD']).trim();
      console.log((noSlice ? 'C' : 'B') + ' revision=' + revision + ' platform=' + process.platform + ' owner=' + (owner ?? '—'));
      const selection = selectGateTests({ files, proofs, workspace, projectDirs, commonSet, fields: catalog.fields, noSlice });
      logSelectedFiles(selection.entries, selection.cargoFiles);
      // 问题表上的测试和别的测试一样：改到相关代码（选中）、改了它自己的登记、或本单是它的责任单时才跑（老板 12-10「测试数量不应该跟着 Bug 数量线性增长」）
      const registryChanged = files.some(path => path === 'scripts/test-field-regressions.mjs'
        || (path.startsWith(catalogDir + '/') && !/\/U[^/]*\.json$/.test(path)));
      const fields = catalog.fields.filter(row => registryChanged || selection.selectedSet.has(row.b.path)
        || files.includes(catalogDir + '/' + row.id + '.json') || (owner !== undefined && row.owner === owner));
      console.log('Field entries: ' + fields.length + ' of ' + catalog.fields.length + (fields.length ? ' · ' + fields.map(row => row.id).join(', ') : ''));
      const fixtureNeeds = fixturesUsedBy([...selection.selectedSet, ...fields.map(row => row.b.path)], projectDirs);
      if (fields.some(row => row.b.fixture === 'macos-updater-xctest')) fixtureNeeds.add('updater-tests');
      return { projects: projectList, ...catalog, ...selection, fields, fixtureNeeds };
    });
    if (!values.built) buildTypeScript(projects);
    // pnpm build does not make test fixtures; build only the ones the selected tests and field entries name.
    console.log('Test fixtures: ' + ([...fixtureNeeds].join(', ') || 'none'));
    if (fixtureNeeds.size) buildTestFixtures(fixtureNeeds);

    const selectedPaths = [...selectedSet].filter(path => !commonSet.has(path));
    const selectedSlices = noSlice ? [] : selectedPaths.filter(isProcessSliceTest);
    const selectedLogic = selectedPaths.filter(path => noSlice || !isProcessSliceTest(path));
    const selectedLogicSet = new Set(selectedLogic);

    const results = new Map();
    const cases = {};
    for (const { b } of fields) (cases[b.path] ??= []).push(b);
    const groups = { common: [], selected: [], field: [] };
    ensureCompileCache();
    const envWorkers = process.env.VITEST_MAX_WORKERS ? Number(process.env.VITEST_MAX_WORKERS) : undefined;
    const logicInclude = [...new Set([...commonSet, ...selectedLogic, ...fields.map(row => row.b.path)])];
    const logicExclude = [...configDefaults.exclude, stageTests, ...(noSlice ? [sliceTests, dispatchSlice, mailboxSliceTest] : [])];
    const logicSetup = [join(root, catalogDir, 'assertion-count.mjs'), join(root, 'scripts/test-pool-cleanup.mjs')];
    const logicProjects = classifyLogicProjects(logicInclude, logicSetup, logicExclude, envWorkers);
    await timed('summary', async () => {
      ctx = await createVitest('test', {
        root, run: true, watch: false,
        ...(envWorkers !== undefined && { maxWorkers: envWorkers }),
        setupFiles: logicSetup, provide: { fieldRoot: root, fieldCases: cases },
        projects: logicProjects,
      });
      await ctx.init();
      for (const spec of await ctx.globTestSpecifications()) {
        const path = portable(spec.moduleId);
        if (commonSet.has(path)) groups.common.push(spec);
        else if (selectedLogicSet.has(path)) groups.selected.push(spec);
        else if (cases[path]) groups.field.push(fieldSpecification(spec, path, cases[path]));
      }
      for (const path of commonSet) if (!groups.common.some(spec => portable(spec.moduleId) === path)) {
        errors.push('常跑文件未选中 ' + path);
      }
      for (const path of selectedLogic) {
        if (!groups.selected.some(spec => portable(spec.moduleId) === path)) {
          errors.push('选中文件未匹配 ' + path);
        }
      }
    });

    for (const part of ['common', 'selected', 'field']) {
      await timed(part, async () => {
        // Static checks and Rust unit tests run during common's 10s budget while 2-worker Vitest runs cleanly in selected.
        const checks = part === 'common' ? staticChecks().catch(error => errors.push(error.message)) : undefined;
        const cargoRun = part === 'common' && runCargo ? cargoAsync('test').catch(error => errors.push(error.message)) : undefined;
        try {
          const specs = groups[part];
          let filesCount = specs.length;
          let completed = 0;
          if (specs.length) {
            const run = await ctx.runTestSpecifications(specs);
            completed += collectModules(run, specs, part, results, errors);
          }
          if (part === 'selected' && selectedSlices.length) {
            const sliceCtx = await createVitest('test', {
              root, run: true, watch: false, maxWorkers: 2,
              include: selectedSlices,
              exclude: [...configDefaults.exclude, stageTests],
              setupFiles: logicSetup, provide: { fieldRoot: root, fieldCases: cases },
            });
            try {
              await sliceCtx.init();
              const sliceSpecs = await sliceCtx.globTestSpecifications();
              for (const path of selectedSlices) {
                if (!sliceSpecs.some(spec => portable(spec.moduleId) === path)) errors.push('选中文件未匹配 ' + path);
              }
              if (sliceSpecs.length) {
                const run = await sliceCtx.runTestSpecifications(sliceSpecs);
                completed += collectModules(run, sliceSpecs, 'selected', results, errors);
                filesCount += sliceSpecs.length;
              }
            } finally { await sliceCtx.close(); }
          }
          if (filesCount) console.log(part + ' files=' + filesCount + ' completedCases=' + completed);
        } finally { await Promise.all([checks, cargoRun]); }
      }).catch(error => errors.push(part + ' ' + error.message));
    }
    await timed('summary', () => checkFieldResults(fields, results)).catch(error => errors.push(error.message));
  } catch (error) { errors.push(error.message); }
  finally {
    if (ctx) await timed('summary', () => ctx.close());
    console.log((noSlice ? 'C' : 'B') + ' seconds (' + process.platform + ') ' + JSON.stringify(Object.fromEntries(
      Object.entries(times).map(([part, seconds]) => [part, Number(seconds.toFixed(3))]))) +
      ' total=' + Object.values(times).reduce((a, b) => a + b, 0).toFixed(3));
  }
  for (const warning of budgetFailures(times)) console.warn((noSlice ? 'C' : 'B') + ' 耗时告警 · ' + warning);
  if (errors.length) throw Error(errors.join('\n'));
}

async function main() {
  const { values } = parseArgs({ options: {
    changed: { type: 'string' }, built: { type: 'boolean' }, stage: { type: 'boolean' }, common: { type: 'boolean' },
    'no-slice': { type: 'boolean' }, proof: { type: 'string', multiple: true }, owner: { type: 'string' },
  } });
  const { changed, built, stage, common } = values;
  if (Number(changed !== undefined) + Number(!!stage) + Number(!!common) > 1) {
    throw Error('Choose one of --changed <base>, --common or --stage.');
  }
  if (changed !== undefined) {
    await runB(values);
    return;
  }
  const projects = activeProjects();
  const full = !stage && !common;
  if (!built) buildTypeScript(projects);
  if (full) buildTestFixtures();
  if (!stage && !common) for (const [program, args] of commonChecks) run(program, args);
  ensureCompileCache();
  const envWorkers = process.env.VITEST_MAX_WORKERS ? Number(process.env.VITEST_MAX_WORKERS) : undefined;
  const include = stage ? projects.map(dir => portable(dir) + '/test/' + stageTests)
    : common ? [...commonTests, localProof] : [...projects.map(dir => pattern(portable(dir))), localProof, 'scripts/test/field-regressions/*.slice.test.ts'];
  const exclude = [...configDefaults.exclude, ...(stage ? [] : [stageTests])];
  const vitest = options => startVitest('test', [], { root, run: true, watch: false, ...(envWorkers !== undefined && { maxWorkers: envWorkers }), ...options });
  const cleanupSetup = [join(root, 'scripts/test-pool-cleanup.mjs')];
  let checkError;
  const checks = common ? staticChecks().catch(error => { checkError = error; }) : undefined;
  if (common) {
    await vitest({ projects: classifyLogicProjects(include, cleanupSetup, exclude, envWorkers) });
  } else if (full && !process.env.VITEST_MAX_WORKERS) {
    // Without VITEST_MAX_WORKERS Vitest uses one worker per core, less one. Logic files keep that default; files that
    // start engines, hosts and proxies (*.slice.test.ts and test/slice-*/) then run on 2 workers, the
    // count every pipeline gate uses for slices on a shared 15-core Mac. One per core overloads the machine.
    await vitest({ include, setupFiles: cleanupSetup, exclude: [...exclude, sliceTests, '**/slice-*/**'] });
    await vitest({ include: [...projects.flatMap(dir => [portable(dir) + '/test/' + sliceTests,
      portable(dir) + '/test/**/slice-*/**/*.{test,spec}.{ts,tsx}']),
      'scripts/test/field-regressions/*.slice.test.ts'], setupFiles: cleanupSetup, exclude, maxWorkers: 2 });
  } else await vitest({ include, setupFiles: cleanupSetup, exclude });
  if (checks) {
    await checks;
    if (checkError) throw checkError;
  }
  if (!process.exitCode && full) cargo('test');
}

if (import.meta.main) await main();
