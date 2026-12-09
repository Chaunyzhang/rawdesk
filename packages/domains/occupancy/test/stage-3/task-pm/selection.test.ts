import { expect, it } from 'vitest';
import type { AgentModelTable } from '@rawdesk/contracts/harness';
import { checkSelection, selectAccount } from '../../../src/accounts.js';

const table: AgentModelTable = { state: 'listed', observedAtMs: 1, sourceRef: 'probe', models: [{ model: 'main', efforts: [] }],
  permissionModes: [{ mode: 'default', asks: true, isDefault: true }, { mode: 'bypassPermissions', asks: false }] };
const agyTable: AgentModelTable = { state: 'listed', observedAtMs: 1, sourceRef: 'acp', models: [{ model: 'gemini', efforts: [] }],
  permissionModes: [
    { mode: 'default', asks: true, isDefault: true },
    { mode: 'plan', asks: true }] };

it('keeps the permission mode for the same Agent and clears it for another', () => {
  const previous = { accountRef: 'a', driverId: 'claude', permissionMode: 'default' };
  expect(selectAccount({ accountRef: 'a', driverId: 'claude' }, previous)).toMatchObject({ permissionMode: 'default' });
  expect(selectAccount({ accountRef: 'b', driverId: 'codex' }, previous)).not.toHaveProperty('permissionMode');
  // null returns the role to the Agent's usual setup.
  expect(selectAccount({ accountRef: 'a', driverId: 'claude', permissionMode: null }, previous)).toMatchObject({ permissionMode: null });
});

it('takes only a mode the Agent listed, and any mode when there is no list', () => {
  const chosen = { accountRef: 'a', driverId: 'claude', permissionMode: 'default' };
  expect(checkSelection(chosen, { table })).toEqual(chosen);
  expect(checkSelection({ ...chosen, permissionMode: 'auto' }, { table })).toEqual({ invalid: 'permissionMode' });
  expect(checkSelection({ ...chosen, permissionMode: 'auto' }, {})).toMatchObject({ permissionMode: 'auto' });
  expect(checkSelection({ ...chosen, permissionMode: null }, { table })).toMatchObject({ permissionMode: null });
});

it('accepts only modes in the recorded agy list and requires a list with a hint (M1, S6)', () => {
  const base = { accountRef: 'agy-a', driverId: 'agy' };
  expect(checkSelection({ ...base, permissionMode: 'default' }, { table: agyTable })).toEqual({ ...base, permissionMode: 'default' });
  expect(checkSelection({ ...base, permissionMode: 'plan' }, { table: agyTable })).toEqual({ ...base, permissionMode: 'plan' });
  expect(checkSelection({ ...base, permissionMode: 'auto' }, { table: agyTable })).toEqual({ invalid: 'permissionMode' });
  expect(checkSelection({ ...base, permissionMode: 'accept-edits' }, { table: agyTable })).toEqual({ invalid: 'permissionMode' });
  expect(checkSelection({ ...base, permissionMode: null }, { table: agyTable })).toEqual({ ...base, permissionMode: null });
  // S6: agy without a recorded mode list cannot accept a non-null permissionMode and explains how to obtain one.
  const noListHint = '先让这个 Agent 开一次会话，取得可用权限模式后再选。';
  expect(checkSelection({ ...base, permissionMode: 'default' }, {})).toEqual({ invalid: 'permissionMode', hint: noListHint });
  expect(checkSelection({ ...base, permissionMode: 'plan' }, { table: { ...agyTable, permissionModes: [] } }))
    .toEqual({ invalid: 'permissionMode', hint: noListHint });
  expect(checkSelection({ ...base, permissionMode: null }, {})).toEqual({ ...base, permissionMode: null });
  expect(checkSelection(base, {})).toEqual(base);
});
