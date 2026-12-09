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
import { createEmptyWorld } from '../../../src/world.js';
import { seedCompanyLikeWorld } from '../../fixtures/company-like.js';

const validateOrgObject = getValidator('#/definitions/OrganizationObject');
const validateOrgChanges = getValidator('#/definitions/OrganizationChanges');
const validateUpdateParams = getValidator('#/definitions/UpdateOrganizationParams');
const validateReviseSettingsParams = getValidator('#/definitions/ReviseSettingsParams');
const validateNamedConfig = getValidator('#/definitions/NamedConfiguration');
const validateCreatedOrg = getBaseValidator('#/definitions/CreatedOrganization');

const instance = { deviceId: 'mac-host', instanceId: 'dev-1' };
const caller = { source: instance, principal: 'owner' as const, subjectId: 'boss', sourceGeneration: 1 };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office-root', relativePath: '.' };

function schemaPaths(validate: ReturnType<typeof getValidator>, value: unknown): string[] {
  const ok = validate(value);
  expect(ok).toBe(false);
  return (validate.errors ?? []).map(err => `${err.instancePath}:${err.keyword}:${String(err.params?.additionalProperty ?? '')}`);
}

function mapReader(world: WorldAddress, rows: Map<string, OrganizationRow>): OrganizationReader {
  return {
    world,
    readRow(ref) {
      return rows.get(`${ref.domain}\0${ref.id}`);
    },
  };
}

describe('ORG1 domain schemas and node rules (#20 / #22 / NamedConfiguration)', () => {
  it('stores rules on nodes only and rejects role-level rules or retired businessRules in schemas', () => {
    const seeded = seedCompanyLikeWorld({
      source: instance,
      caller,
      workspace: office,
      keys: { rules: '所有外发必须附来源。' },
    });
    const rows = new Map<string, OrganizationRow>();
    for (const write of seeded.rows) rows.set(`${write.ref.domain}\0${write.ref.id}`, write.next);
    const reader = mapReader(seeded.world, rows);

    const nodeObj = organizationObject(reader, { kind: 'node', id: seeded.ids.nodeId })!;
    const roleObj = organizationObject(reader, { kind: 'role', id: seeded.ids.leadId })!;
    const rawObj = organizationObject(reader, { kind: 'role', id: 'raw' })!;
    const worldObj = organizationObject(reader, { kind: 'world', id: seeded.world.worldId })!;

    expect(nodeObj.settings).toEqual({ rules: '所有外发必须附来源。' });
    for (const role of [rawObj, roleObj]) {
      expect(role.settings).toBeDefined();
      expect('rules' in (role.settings ?? {})).toBe(false);
      expect('businessRules' in (role.settings ?? {})).toBe(false);
    }

    // Empty world has no node rules or retired businessRules.
    const empty = createEmptyWorld(
      { commandId: 'empty', method: 'organization.create', protocolMajor: 1, target: instance, params: { workspace: office } },
      caller,
    );
    const emptyRows = new Map<string, OrganizationRow>();
    for (const write of empty.changes.rows) emptyRows.set(`${write.ref.domain}\0${write.ref.id}`, write.next);
    const emptyRaw = organizationObject(mapReader(empty.result.world, emptyRows), { kind: 'role', id: 'raw' })!;
    expect('rules' in (emptyRaw.settings ?? {})).toBe(false);
    expect('businessRules' in (emptyRaw.settings ?? {})).toBe(false);

    // ReviseSettingsParams schema: node accepts rules only; role/world reject forbidden settings fields cleanly.
    expect(validateReviseSettingsParams({ subject: { kind: 'node', id: seeded.ids.nodeId }, settings: { rules: '新规则' } })).toBe(true);
    expect(
      schemaPaths(validateReviseSettingsParams, { subject: { kind: 'node', id: seeded.ids.nodeId }, settings: { prompt: '非法字段' } }),
    ).toContain('/settings:required:');
    expect(
      schemaPaths(validateReviseSettingsParams, {
        subject: { kind: 'node', id: seeded.ids.nodeId },
        settings: { rules: '合法规则', prompt: '非法字段' },
      }),
    ).toContain('/settings:additionalProperties:prompt');
    expect(
      schemaPaths(validateReviseSettingsParams, { subject: { kind: 'role', id: seeded.ids.leadId }, settings: { rules: '不可写' } }),
    ).toContain('/settings:additionalProperties:rules');
    expect(
      schemaPaths(validateReviseSettingsParams, {
        subject: { kind: 'role', id: seeded.ids.leadId },
        settings: { prompt: '正常字段', businessRules: '已废止字段' },
      }),
    ).toContain('/settings:additionalProperties:businessRules');
    expect(
      schemaPaths(validateReviseSettingsParams, { subject: { kind: 'world', id: seeded.world.worldId }, settings: { prompt: '世界无设置' } }),
    ).toContain('/subject/kind:enum:');
    expect(
      schemaPaths(validateReviseSettingsParams, { subject: { kind: 'org', id: seeded.ids.orgId }, settings: { rules: '组织无设置' } }),
    ).toContain('/subject/kind:enum:');

    // OrganizationObject schema enforces the same split.
    expect(validateOrgObject({ ...nodeObj, settings: { rules: '规则' } }), JSON.stringify(validateOrgObject.errors)).toBe(true);
    expect(
      schemaPaths(validateOrgObject, {
        ...roleObj,
        settings: { prompt: 'ok', rules: 'no' },
      }),
    ).toContain('/settings:additionalProperties:rules');
    expect(
      schemaPaths(validateOrgObject, {
        ...worldObj,
        settings: { prompt: 'no' },
      }),
    ).toContain(':not:');
  });

  it('removes harness and reasoningEffort from NamedConfiguration', () => {
    expect(validateNamedConfig({ name: '日常', roleDescription: '处理日常' })).toBe(true);
    expect(validateNamedConfig({ name: '极简' })).toBe(true);
    expect(schemaPaths(validateNamedConfig, { name: '旧1', harness: 'codex' })).toContain(':additionalProperties:harness');
    expect(schemaPaths(validateNamedConfig, { name: '旧2', reasoningEffort: 'high' })).toContain(
      ':additionalProperties:reasoningEffort',
    );
  });

  it('allows null only on directory fields in UpdateOrganizationParams and omits cleared directories from stored rows and CreatedOrganization', () => {
    for (const dirChange of [{ office: null }, { roots: null }, { defaultRoot: null }]) {
      expect(validateUpdateParams({ subject: { kind: 'world', id: seededWorldId() }, changes: dirChange })).toBe(true);
      expect(validateOrgChanges(dirChange)).toBe(false);
    }

    for (const key of ['displayName', 'responsibility', 'permissionTags', 'executionScope', 'relations']) {
      expect(validateUpdateParams({ subject: { kind: 'role', id: 'r1' }, changes: { [key]: null } })).toBe(false);
    }

    const seeded = seedCompanyLikeWorld({ source: instance, caller, workspace: office });
    const rows = new Map<string, OrganizationRow>();
    for (const write of seeded.rows) rows.set(`${write.ref.domain}\0${write.ref.id}`, write.next);
    const reader = mapReader(seeded.world, rows);

    const worldObj = organizationObject(reader, { kind: 'world', id: seeded.world.worldId })!;
    const clearedWorldValues = { ...worldObj.values };
    delete clearedWorldValues.office;
    const clearedWorldObj = { ...worldObj, values: clearedWorldValues };
    const ref = organizationRef(worldObj.subject);
    const prev = rows.get(`${ref.domain}\0${ref.id}`)!;
    const nextValue = organizationValue(reader, clearedWorldObj);
    rows.set(`${ref.domain}\0${ref.id}`, { version: prev.version + 1, value: nextValue });
    expect('office' in nextValue).toBe(false);
    expect(organizationObject(reader, { kind: 'world', id: seeded.world.worldId })?.values.office).toBeUndefined();
    expect(validateOrganizationValues(reader, { kind: 'world', id: seeded.world.worldId }, clearedWorldValues)).toBeUndefined();

    // CreatedOrganization validates both with workspace present and with workspace omitted after office clear.
    const rawAddress = { ...seeded.world, roleId: 'raw' };
    expect(validateCreatedOrg({ world: seeded.world, roles: [{ address: rawAddress, displayName: 'RAW' }], workspace: office, version: 1 })).toBe(true);
    expect(validateCreatedOrg({ world: seeded.world, roles: [{ address: rawAddress, displayName: 'RAW' }], version: 2 })).toBe(true);
  });
});

function seededWorldId() {
  return 'world-org1';
}
