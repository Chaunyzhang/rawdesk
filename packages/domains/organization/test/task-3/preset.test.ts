import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { CommandEnvelope } from '@rawdesk/contracts/base';
import { applyPreset, type CompanyPreset, type PresetRole } from '../../src/preset.js';

const directory = new URL('../../../../../presets/default/', import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, directory), 'utf8'));

it('applies the default business and directed role relations independently of display names', () => {
  const preset: CompanyPreset = read('company.json');
  const roles: PresetRole[] = preset.roles.map(key => read(`roles/${key}.json`));
  const target = { deviceId: 'installed-mac', instanceId: 'dev' };
  const workspace = { ownerDeviceId: target.deviceId, rootId: 'selected-root', relativePath: '.' };
  const command: CommandEnvelope<'organization.create'> = {
    commandId: 'create', method: 'organization.create', protocolMajor: 1,
    target, params: { presetId: preset.id, workspace },
  };
  const owner = { source: target, principal: 'owner' as const, subjectId: 'boss', sourceGeneration: 1 };
  const { result, changes } = applyPreset(command, owner, preset, roles);
  expect(result.company).toMatchObject(target);
  expect(result.company.companyId).not.toBe(target.deviceId);
  expect(changes.rows.find(row => row.ref.domain === 'organization.business')?.next.value).toMatchObject({ workspace });
  expect(result.roles.map(role => role.displayName)).toEqual(['CEO', 'Leader', 'PM', 'Worker']);
  const addresses = result.roles.map(role => role.address);
  expect(changes.rows.filter(row => row.ref.domain === 'organization.relation').map(row => row.next)).toEqual(
    addresses.slice(1).map((to, index) => ({
      version: 1, value: { kind: 'supervises', from: addresses[index], to, presetVersion: preset.version },
    })),
  );
  const renamed = roles.map(role => ({ ...role, displayName: role.key === 'ceo' ? '总负责人' : role.displayName }));
  const reapplied = applyPreset(command, owner, preset, renamed);
  expect(reapplied.result.roles[0]).toEqual({ address: addresses[0], displayName: '总负责人' });
});
