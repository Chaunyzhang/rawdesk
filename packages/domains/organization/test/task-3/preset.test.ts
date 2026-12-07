import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { CommandEnvelope } from '@rawdesk/contracts/base';
import { applyWorldPreset, loadWorldPresetDirectory } from '../../src/preset.js';

const presetsRoot = fileURLToPath(new URL('../../../../../presets/', import.meta.url));

it('applies the default business and directed role relations independently of display names', () => {
  const preset = loadWorldPresetDirectory(presetsRoot, 'default');
  const target = { deviceId: 'installed-mac', instanceId: 'dev' };
  const workspace = { ownerDeviceId: target.deviceId, rootId: 'selected-root', relativePath: '.' };
  const command: CommandEnvelope<'organization.create'> = {
    commandId: 'create', method: 'organization.create', protocolMajor: 1,
    target, params: { presetId: preset.id, workspace },
  };
  const owner = { source: target, principal: 'owner' as const, subjectId: 'boss', sourceGeneration: 1 };
  const { result, changes } = applyWorldPreset(command, owner, preset);
  expect(result.world).toMatchObject(target);
  expect(result.world.worldId).not.toBe(target.deviceId);
  expect(changes.rows.find(row => row.ref.domain === 'organization.business')?.next.value).toMatchObject({ workspace });
  expect(result.roles.map(role => role.displayName)).toEqual(['RAW', 'Leader', 'PM', 'Worker']);
  const ids = result.roles.map(role => role.address.roleId);
  expect(changes.rows.filter(row => row.ref.domain === 'organization.relation').map(row => row.next)).toEqual(
    ids.slice(1).map((to, index) => ({
      version: 1,
      value: {
        relationId: expect.any(String),
        kind: 'supervises',
        from: { kind: 'role', id: ids[index]! },
        to: { kind: 'role', id: to },
        responsibility: expect.any(String),
        origin: 'preset',
        presetId: preset.id,
        presetVersion: preset.version,
      },
    })),
  );
  const renamed = {
    ...preset,
    roles: preset.roles.map(role => ({ ...role, displayName: role.key === 'leader' ? '总负责人' : role.displayName })),
  };
  const reapplied = applyWorldPreset(command, owner, renamed);
  expect(reapplied.result.roles.slice(0, 2)).toEqual([
    { address: result.roles[0]!.address, displayName: 'RAW' },
    { address: result.roles[1]!.address, displayName: '总负责人' },
  ]);
});
