import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { configDefaults } from 'vitest/config';
import { startVitest } from 'vitest/node';
import { activeProjects, buildTestFixtures, buildTypeScript, cargo, root, run } from './build.mjs';
import { commonChecks, commonTests } from './test-common.mjs';

const { values } = parseArgs({ options: {
  changed: { type: 'string' }, built: { type: 'boolean' },
  stage: { type: 'boolean' }, common: { type: 'boolean' },
} });
const { changed, built, stage, common } = values;
if (Number(changed !== undefined) + Number(!!stage) + Number(!!common) > 1) {
  throw Error('Choose one of --changed <base>, --common or --stage.');
}

const projects = activeProjects();
const proxy = 'apps/tree-proxy';
const stageTests = '**/*.stage.test.ts';
const sliceTests = '**/*.slice.test.ts';
const full = changed === undefined && !stage && !common;
const pattern = dir => dir + '/test/**/*.{test,spec}.{ts,tsx}';

function changedProjects(base) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const tree = git(['rev-parse', '--verify', '--end-of-options', base + '^{tree}']).trim();
  const files = [
    git(['diff', '--name-only', '--no-renames', '-z', tree, '--']),
    git(['ls-files', '--others', '--exclude-standard', '-z']),
  ].join('').split('\0').filter(Boolean);
  const listing = execFileSync('pnpm', ['list', '--recursive', '--depth=-1', '--json'], { cwd: root, encoding: 'utf8' });
  const workspace = JSON.parse(listing)
    .filter(p => p.path !== root && existsSync(join(p.path, 'package.json')))
    .map(p => {
      const manifest = JSON.parse(readFileSync(join(p.path, 'package.json'), 'utf8'));
      return { ...p, dir: relative(root, p.path).split(sep).join('/'),
        dependencies: Object.assign({}, manifest.dependencies, manifest.devDependencies,
          manifest.optionalDependencies, manifest.peerDependencies) };
    }).filter(p => p.dir);
  const reasons = new Map();
  const add = (dir, why) => {
    if (!reasons.has(dir)) reasons.set(dir, new Set());
    reasons.get(dir).add(why);
  };

  for (const file of files) {
    const project = workspace.filter(p => file.startsWith(p.dir + '/')).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (project) add(project.dir, 'changed');
    else if (file.startsWith(proxy + '/')) add(proxy, 'changed');
    else if (/^(package\.json|pnpm-(lock|workspace)\.yaml|tsconfig[^/]*\.json)$/.test(file) ||
      file.startsWith('scripts/') || file.startsWith('presets/') || file.startsWith('fixtures/')) {
      for (const { dir } of workspace) add(dir, 'shared project input ' + file);
      add(proxy, 'shared project input ' + file);
    }
  }

  // Some tests start a process or load another package without a workspace dependency.
  const processConsumers = new Map([
    ['apps/engine', ['apps/supervisor', 'apps/cli']],
    ['apps/driver-host', ['apps/supervisor', 'apps/cli', 'apps/engine']],
    [proxy, ['apps/supervisor', 'apps/cli']],
    ['apps/cli', ['apps/engine']],
  ]);
  for (const dir of reasons.keys()) {
    const source = workspace.find(p => p.dir === dir);
    if (source) {
      for (const project of workspace) {
        if (project.dependencies[source.name]?.startsWith('workspace:')) add(project.dir, 'depends on ' + dir);
      }
    }
    if (dir === 'packages/contracts') add(proxy, 'depends on ' + dir);
    for (const consumer of processConsumers.get(dir) ?? []) add(consumer, 'starts ' + dir);
    if (dir === 'packages/sqlite-store') add('packages/command-runtime', 'tests load ' + dir);
  }
  console.log('Selected projects for ' + base + ':');
  for (const [dir, why] of [...reasons].sort(([a], [b]) => a.localeCompare(b))) {
    console.log('  ' + dir + ' · ' + [...why].join(', '));
  }
  console.log('  Common checks and tests · scripts/test-common.mjs');
  return reasons;
}

const selected = changed === undefined ? undefined : changedProjects(changed);
const normal = projects.map(dir => relative(root, dir).split(sep).join('/'))
  .filter(dir => !selected || selected.has(dir)).map(pattern);
const include = stage ? projects.map(dir => relative(root, dir).split(sep).join('/') + '/test/' + stageTests)
  : common ? commonTests : [...normal, ...(selected ? commonTests : [])];
const exclude = [...configDefaults.exclude, ...(stage ? [] : [stageTests]), ...(selected ? [sliceTests] : [])];

if (!built) {
  buildTypeScript(projects);
  if (full || selected?.has('apps/supervisor') || selected?.has('packages/system-integrations') || selected?.has(proxy)) {
    buildTestFixtures();
  }
}
if (!stage) for (const [program, args] of commonChecks) run(program, args);
const vitest = await startVitest('test', [], { root, include, exclude, run: true, watch: false });
await vitest.close();
if (!process.exitCode && (full || selected?.has(proxy) || selected?.has('packages/contracts'))) cargo('test');
