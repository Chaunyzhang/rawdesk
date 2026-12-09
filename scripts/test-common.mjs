import { performanceScript } from './test-field-regressions.mjs';

export const commonTests = [
  'apps/engine/test/stage-3/task-i18/relay.test.ts',
  'apps/engine/test/s1view/round-history.test.ts',
  'apps/engine/test/stage-2/task-4/world-evidence.test.ts',
  'apps/engine/test/stage-2/task-11/provider-requests.test.ts',
  'apps/engine/test/stage-2/task-11/intervention.test.ts',
  'apps/engine/test/task-18/intervene.test.ts',
  'apps/supervisor/test/stage-2/task-wire/mailbox.test.ts',
  'packages/command-runtime/test/stage-2/task-32/accounts.test.ts',
  'packages/domains/privacy/test/task-10/injection.test.ts',
  'packages/driver-agy/test/stage-2/task-10/acp.test.ts',
  'packages/driver-claude/test/stage-2/task-8/control.test.ts',
  'packages/driver-codex/test/stage-2/task-9/codex.test.ts',
  'packages/search-views/test/stage-2/task-29/role-activity.test.ts',
  'packages/sqlite-store/test/task-2/fault-replay.test.ts',
];

export const commonChecks = [
  ['pnpm', ['gen:contracts', '--check']],
  ['pnpm', ['exec', 'depcruise', '--config', '.dependency-cruiser.mjs', '.']],
  [process.execPath, ['--test', 'scripts/dependency-boundaries.test.mjs']],
];

const proxy = 'apps/tree-proxy';
// These inputs are exercised by the gate and its own proofs. Build and
// packaging scripts remain shared inputs to the workspace projects.
const gateScripts = new Set(['scripts/test.mjs', 'scripts/test-common.mjs', 'scripts/test-field-regressions.mjs', performanceScript]);

export function selectProjects(files, workspace) {
  const reasons = new Map();
  const add = (dir, why) => {
    if (!reasons.has(dir)) reasons.set(dir, new Set());
    reasons.get(dir).add(why);
  };

  for (const file of files) {
    if (file.startsWith('fixtures/field-regressions/') || gateScripts.has(file) ||
      file.startsWith('scripts/test/stage-3/task-3f-03/') || file.startsWith('scripts/test/slice-3f-03/')) continue;
    const project = workspace.filter(p => file.startsWith(p.dir + '/')).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (project) add(project.dir, 'changed');
    else if (file.startsWith(proxy + '/')) add(proxy, 'changed');
    else if (file.startsWith('plugins/template-company/') && workspace.some(p => p.dir === 'plugins/template-runner')) {
      add('plugins/template-runner', 'changed ' + file);
    }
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
  return reasons;
}
