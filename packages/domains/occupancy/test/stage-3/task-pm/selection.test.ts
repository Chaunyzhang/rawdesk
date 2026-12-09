import { expect, it } from 'vitest';
import type { AgentModelTable } from '@rawdesk/contracts/harness';
import { checkSelection, selectAccount } from '../../../src/accounts.js';

const table: AgentModelTable = { state: 'listed', observedAtMs: 1, sourceRef: 'probe', models: [{ model: 'main', efforts: [] }],
  permissionModes: [{ mode: 'default', asks: true, isDefault: true }, { mode: 'bypassPermissions', asks: false }] };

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
