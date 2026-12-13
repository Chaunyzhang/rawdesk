import type { SnapshotPosition } from '@rawdesk/contracts/base';
import type { ManageData } from './fixtures.js';

// Unloaded pages have no authoritative target, generation or commit yet.
export const emptyPosition = (snapshotId: string): SnapshotPosition => ({
  complete: false, connectionGeneration: 0, filter: {}, snapshotId,
  target: { deviceId: '', instanceId: '' }, watermark: 0,
});

export const emptyManage = (): ManageData => ({
  dispatch: new Map(),
  wakes: new Map(),
  revisions: new Map(),
  folders: [],
  businessBudgets: new Map(),
  accounts: [],
  live: new Map(),
  pluginErrors: [],
  orgCharts: new Map(),
  errors: {},
});
