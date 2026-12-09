import { describe, expect, it } from 'vitest';
import type { WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { getValidator as getBaseValidator } from '@rawdesk/contracts/base/validate';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import {
  organizationObject,
  organizationRef,
  organizationValue,
  validateOrganizationValues,
  type OrganizationReader,
  type OrganizationRow,
} from '../../../src/relations.js';
import {
  defaultWorldPreset,
  instantiateWorldPreset,
  parseWorldPreset,
  type WorldPreset,
} from '../../../src/world-preset.js';

const validateOrgObject = getValidator('#/definitions/OrganizationObject');
const validateOrgChanges = getValidator('#/definitions/OrganizationChanges');
const validateUpdateParams = getValidator('#/definitions/UpdateOrganizationParams');
const validateReviseSettingsParams = getValidator('#/definitions/ReviseSettingsParams');
const validateNamedConfig = getValidator('#/definitions/NamedConfiguration');
const validateCreatedOrg = getBaseValidator('#/definitions/CreatedOrganization');

const instance = { deviceId: 'mac-host', instanceId: 'dev-1' };
const world: WorldAddress = { ...instance, worldId: 'world-org1' };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office-root', relativePath: '.' };

function schemaPaths(validate: ReturnType<typeof getValidator>, value: unknown): string[] {
  const ok = validate(value);
  expect(ok).toBe(false);
  return (validate.errors ?? []).map(err => `${err.instancePath}:${err.keyword}:${String(err.params?.additionalProperty ?? '')}`);
}

function mapReader(rows: Map<string, OrganizationRow>): OrganizationReader {
  return {
    world,
    readRow(ref) {
      return rows.get(`${ref.domain}\0${ref.id}`);
    },
  };
}

describe('ORG1 domain schemas and preset isolation (#20 / #22 / NamedConfiguration)', () => {
  it('stores businessRules on nodes only and rejects role-level businessRules in presets and schemas', () => {
    const preset: WorldPreset = {
      id: 'org1-rules-preset',
      version: 1,
      nodeKinds: ['business'],
      budgetNodeKinds: ['business'],
      credentialNodeKinds: [],
      nodes: [{ key: 'biz', nodeKind: 'business', displayName: '主业务', rules: '所有外发必须附来源。' }],
      roles: [
        { key: 'leader', displayName: '负责人', executionScope: { kind: 'node', nodeKey: 'biz' }, prompt: '统筹业务。' },
        { key: 'worker', displayName: '专员', executionScope: { kind: 'node', nodeKey: 'biz' }, prompt: '落实任务。' },
      ],
      relations: [],
    };
    const parsed = parseWorldPreset(preset);
    const built = instantiateWorldPreset(parsed, { world, office });
    expect(built.nodes[0]?.organization.settings).toEqual({ businessRules: '所有外发必须附来源。' });
    for (const role of [built.raw, ...built.roles]) {
      expect(role.organization.settings).toBeDefined();
      expect('businessRules' in (role.organization.settings ?? {})).toBe(false);
    }

    // Default preset must have no role-level businessRules either.
    const defBuilt = instantiateWorldPreset(defaultWorldPreset, { world, office });
    for (const role of [defBuilt.raw, ...defBuilt.roles]) {
      expect('businessRules' in (role.organization.settings ?? {})).toBe(false);
    }

    // parseWorldPreset rejects role-level businessRules.
    expect(() =>
      parseWorldPreset({
        ...preset,
        roles: [{ ...preset.roles[0]!, businessRules: '禁止放在岗位上。' } as never],
      }),
    ).toThrow(/roles\[0\]\.businessRules|businessRules/);

    // ReviseSettingsParams schema: node accepts businessRules only; role rejects businessRules cleanly with exact pointer; world is rejected.
    expect(validateReviseSettingsParams({ subject: { kind: 'node', id: 'biz' }, settings: { businessRules: '新规则' } })).toBe(true);
    expect(
      schemaPaths(validateReviseSettingsParams, { subject: { kind: 'node', id: 'biz' }, settings: { prompt: '非法字段' } }),
    ).toContain('/settings:required:');
    expect(
      schemaPaths(validateReviseSettingsParams, {
        subject: { kind: 'node', id: 'biz' },
        settings: { businessRules: '合法规则', prompt: '非法字段' },
      }),
    ).toContain('/settings:additionalProperties:prompt');
    expect(
      schemaPaths(validateReviseSettingsParams, { subject: { kind: 'role', id: 'leader' }, settings: { businessRules: '不可写' } }),
    ).toContain('/settings:additionalProperties:businessRules');
    expect(
      schemaPaths(validateReviseSettingsParams, {
        subject: { kind: 'role', id: 'leader' },
        settings: { prompt: '正常字段', businessRules: '混合携带也指到该字段' },
      }),
    ).toContain('/settings:additionalProperties:businessRules');
    expect(
      schemaPaths(validateReviseSettingsParams, { subject: { kind: 'world', id: world.worldId }, settings: { prompt: '世界无设置' } }),
    ).toContain('/subject/kind:enum:');

    // OrganizationObject schema enforces the same split.
    const nodeObj = built.nodes[0]!.organization;
    const roleObj = built.roles[0]!.organization;
    const worldObj = built.world.organization;
    expect(validateOrgObject({ ...nodeObj, settings: { businessRules: '规则' } }), JSON.stringify(validateOrgObject.errors)).toBe(true);
    expect(
      schemaPaths(validateOrgObject, {
        ...roleObj,
        settings: { prompt: 'ok', businessRules: 'no' },
      }),
    ).toContain('/settings:additionalProperties:businessRules');
    expect(
      schemaPaths(validateOrgObject, {
        ...worldObj,
        settings: { prompt: 'no' },
      }),
    ).toContain(':not:');
  });

  it('removes harness and reasoningEffort from NamedConfiguration', () => {
    expect(validateNamedConfig({ name: '日常', model: 'm-1', roleDescription: '处理日常' })).toBe(true);
    expect(validateNamedConfig({ name: '极简', model: 'm-2' })).toBe(true);
    expect(schemaPaths(validateNamedConfig, { name: '旧1', harness: 'codex', model: 'm-1' })).toContain(':additionalProperties:harness');
    expect(schemaPaths(validateNamedConfig, { name: '旧2', model: 'm-1', reasoningEffort: 'high' })).toContain(
      ':additionalProperties:reasoningEffort',
    );
  });

  it('allows null only on directory fields in UpdateOrganizationParams and omits cleared directories from stored rows and CreatedOrganization', () => {
    for (const dirChange of [{ office: null }, { roots: null }, { defaultRoot: null }]) {
      expect(validateUpdateParams({ subject: { kind: 'world', id: world.worldId }, changes: dirChange })).toBe(true);
      expect(validateOrgChanges(dirChange)).toBe(false);
    }

    for (const key of ['displayName', 'responsibility', 'permissionTags', 'executionScope', 'relations']) {
      expect(validateUpdateParams({ subject: { kind: 'role', id: 'r1' }, changes: { [key]: null } })).toBe(false);
    }

    const built = instantiateWorldPreset(defaultWorldPreset, { world, office });
    const rows = new Map<string, OrganizationRow>();
    for (const write of built.rows) rows.set(`${write.ref.domain}\0${write.ref.id}`, write.next);
    const reader = mapReader(rows);

    const worldObj = organizationObject(reader, { kind: 'world', id: world.worldId })!;
    const clearedWorldValues = { ...worldObj.values };
    delete clearedWorldValues.office;
    const clearedWorldObj = { ...worldObj, values: clearedWorldValues };
    const ref = organizationRef(worldObj.subject);
    const prev = rows.get(`${ref.domain}\0${ref.id}`)!;
    const nextValue = organizationValue(reader, clearedWorldObj);
    rows.set(`${ref.domain}\0${ref.id}`, { version: prev.version + 1, value: nextValue });
    expect('office' in nextValue).toBe(false);
    expect(organizationObject(reader, { kind: 'world', id: world.worldId })?.values.office).toBeUndefined();
    expect(validateOrganizationValues(reader, { kind: 'world', id: world.worldId }, clearedWorldValues)).toBeUndefined();

    // CreatedOrganization validates both with workspace present and with workspace omitted after office clear.
    expect(validateCreatedOrg({ world, roles: [{ address: built.raw.address, displayName: 'RAW' }], workspace: office, version: 1 })).toBe(true);
    expect(validateCreatedOrg({ world, roles: [{ address: built.raw.address, displayName: 'RAW' }], version: 2 })).toBe(true);
  });
});
