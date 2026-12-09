import { expect, it } from 'vitest';
import { translateClaudeControlLine } from '../../../src/control.js';
import { claudeAsksOwner, type AppliedConfig, type ClaudeRound } from '../../../src/events.js';
import { claudePermissionModes } from '../../../src/models.js';

const role = { deviceId: 'desk', instanceId: 'instance', worldId: 'world', roleId: 'editor' };
const target = { round: { role, sessionId: 'seat-session', occupancyGeneration: 1, roundId: 'round', attemptId: 'original' },
  vendorSessionId: 'claude-session', vendorConnectionGeneration: 1 };
const config: AppliedConfig = { cwd: '/work', tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 },
  workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, fileId: 'f', volumeId: 'v' },
  accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316' };
const active = (): ClaudeRound => ({ live: { target, consumptionId: 'charge', pendingRequests: [] }, openRequestId: 'open',
  promptId: 'prompt', messageIds: ['mail'], model: 'main-model', accountRef: 'account', accepted: true, consumed: true, usage: {} });
const ask = JSON.stringify({ type: 'control_request', request_id: 'ask', request: {
  subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-call', input: { file_path: '/work/a.txt', content: 'a' } } });

it('offers the modes that keep the owner in charge, and one that never asks', () => {
  expect(claudePermissionModes.map(row => [row.mode, row.asks])).toEqual([
    ['default', true], ['acceptEdits', true], ['plan', true], ['bypassPermissions', false]]);
  expect(claudePermissionModes.filter(row => row.isDefault).map(row => row.mode)).toEqual(['default']);
});

it('puts can_use_tool to the owner only under a chosen mode that asks', () => {
  expect(claudeAsksOwner(undefined)).toBe(false);
  expect(claudeAsksOwner('bypassPermissions')).toBe(false);
  expect(claudeAsksOwner('default')).toBe(true);
  expect(claudeAsksOwner('acceptEdits')).toBe(true);
  // A mode a later Claude adds asks until RawDesk knows otherwise.
  expect(claudeAsksOwner('someNewMode')).toBe(true);
});

it('marks the question for the owner and says the irreversible list was already checked', () => {
  const [asked] = translateClaudeControlLine(active(), { ...config, permissionMode: 'default' }, ask, 1, 1000);
  expect(asked).toMatchObject({ kind: 'driver.approvalPending', vendorRequestId: 'ask', toolCallId: 'tool-call',
    toolName: 'Write', ownerAsk: true, brakeChecked: true });
  const [legacy] = translateClaudeControlLine(active(), config, ask, 1, 1000);
  expect(legacy).toMatchObject({ kind: 'driver.approvalPending', vendorRequestId: 'ask' });
  expect(legacy).not.toHaveProperty('ownerAsk');
  expect(legacy).not.toHaveProperty('brakeChecked');
});
