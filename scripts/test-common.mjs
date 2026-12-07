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
