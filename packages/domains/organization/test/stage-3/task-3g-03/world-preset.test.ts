import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import type { WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { OrganizationObject } from '@rawdesk/contracts/organization';
import type { OrganizationReader, OrganizationRow } from '../../../src/relations.js';
import {
  BUILTIN_RAW_DEFAULT_PROMPT,
  BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
  BUILTIN_RAW_DISPLAY_NAME,
  BUILTIN_RAW_OWNER_CONVERSATION_ID,
  BUILTIN_RAW_ROLE_ID,
  assertBuiltinRawIntact,
  assertInstalledPresetsPreserved,
  canCarryBudgetLimit,
  canCarryCredentialGrant,
  canNodeCarryExecutionScope,
  defaultWorldPreset,
  installPreset,
  instantiateWorldPreset,
  isBuiltinRawSubject,
  parseWorldPreset,
  publishedWorldPresets,
  readNodeScopeCapabilities,
  readPresetProvenance,
  readWorldRelationsProvenance,
  resolvePublishedWorldPreset,
  stablePresetObjectId,
  stampCreatedMember,
  type WorldRowWrite,
} from '../../../src/world-preset.js';
import { minimalPeerWorldPreset, multiCarrierWorldPreset } from './test-presets.js';

function emptyWorldReader(world: WorldAddress, writes: readonly WorldRowWrite[]): OrganizationReader {
  const table = new Map<string, OrganizationRow>();
  for (const write of writes) {
    table.set(`${write.ref.domain}\0${write.ref.id}`, {
      version: write.next.version,
      value: structuredClone(write.next.value),
    });
  }
  return {
    world,
    readRow(ref) {
      return table.get(`${ref.domain}\0${ref.id}`);
    },
  };
}

function applyRowWrites(rows: WorldRowWrite[], extra: WorldRowWrite): WorldRowWrite[] {
  return [...rows, extra];
}

const instance = { deviceId: 'mac-host', instanceId: 'dev-1' };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'world-office', relativePath: '.' };
const worldA: WorldAddress = { ...instance, worldId: 'world-alpha' };
const worldB: WorldAddress = { ...instance, worldId: 'world-beta' };

describe('world-preset parsing, instantiation, and provenance', () => {
  it('instantiates the default world preset with stable addresses, RAW overlay provenance, and named links', () => {
    const first = instantiateWorldPreset(defaultWorldPreset, { world: worldA, office });
    const replay = instantiateWorldPreset(defaultWorldPreset, { world: worldA, office });
    const otherWorld = instantiateWorldPreset(defaultWorldPreset, { world: worldB, office });

    // Deterministic replay produces identical world-scoped IDs, addresses, and rows.
    expect(replay).toEqual(first);

    expect(first.preset.id).toBe('default');
    expect(first.preset.nodeKinds).toEqual(['business', 'department']);
    expect(first.preset.budgetNodeKinds).toEqual(['business']);
    expect(first.preset.credentialNodeKinds).toEqual(['business']);
    expect(first.preset.credentialRoot).toBeUndefined();

    // Built-in RAW identity and default text belong to the world; overlay comes from the preset.
    expect(first.raw.id).toBe(BUILTIN_RAW_ROLE_ID);
    expect(first.raw.address).toEqual({ ...worldA, roleId: 'raw' });
    expect(first.raw.ownerConversationId).toBe(BUILTIN_RAW_OWNER_CONVERSATION_ID);
    expect(first.raw.identityProvenance).toEqual({ origin: 'builtin', owner: 'world' });
    expect(first.raw.defaultTextProvenance).toEqual({ origin: 'builtin', owner: 'world' });
    expect(first.raw.overlayProvenance).toMatchObject({
      origin: 'preset',
      presetId: 'default',
      presetVersion: defaultWorldPreset.version,
    });
    expect(first.raw.organization.values.displayName).toBe(BUILTIN_RAW_DISPLAY_NAME);
    expect(first.raw.organization.values.executionScope).toEqual({ scope: 'world', worldId: worldA.worldId });
    expect(first.raw.organization.values.responsibility).toBe(BUILTIN_RAW_DEFAULT_RESPONSIBILITY);
    expect(first.raw.organization.values.permissionTags).toBeUndefined();
    expect(first.raw.organization.settings?.prompt).toContain(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(first.raw.organization.settings?.prompt).toContain(first.raw.overlayProvenance!.prompt);

    // Preset business node resolved deterministically from local key 'business'.
    expect(first.nodes).toHaveLength(1);
    const biz = first.nodes[0]!;
    expect(biz.localKey).toBe('business');
    expect(biz.nodeKind).toBe('business');
    expect(biz.id).toBe(stablePresetObjectId(worldA.worldId, 'default', 'node', 'business'));
    expect(biz.id).not.toBe('business');
    expect(biz.id).not.toBe(otherWorld.nodes[0]!.id);
    expect(biz.executionScope).toEqual({ scope: 'business', worldId: worldA.worldId, businessId: biz.id });
    expect(biz.roots).toEqual({ preferredRoot: office, roots: [{ kind: 'folder', workspace: office }] });
    expect(biz.provenance).toEqual({
      kind: 'node',
      nodeId: biz.id,
      origin: 'preset',
      presetId: 'default',
      presetVersion: defaultWorldPreset.version,
      nodeKind: 'business',
      nodeKey: 'business',
    });

    // Preset roles resolved with stable addresses and bound to the business node scope.
    expect(first.roles.map(role => role.localKey)).toEqual(['leader', 'pm', 'worker']);
    for (const role of first.roles) {
      expect(role.id).toBe(stablePresetObjectId(worldA.worldId, 'default', 'role', role.localKey));
      expect(role.address).toEqual({ ...worldA, roleId: role.id });
      expect(role.ownerConversationId).toBe(`owner/${role.id}`);
      expect(role.executionScope).toEqual({ scope: 'business', worldId: worldA.worldId, businessId: biz.id });
      expect(role.provenance).toEqual({
        kind: 'role',
        roleId: role.id,
        origin: 'preset',
        presetId: 'default',
        presetVersion: defaultWorldPreset.version,
        roleKey: role.localKey,
      });
      expect(role.organization.values.permissionTags).toBeUndefined();
    }

    // Named links resolve from local keys (including built-in 'raw') to actual RoleAddress/OrganizationSubject IDs.
    const leaderId = first.roleAddressesByKey.get('leader')!.roleId;
    const pmId = first.roleAddressesByKey.get('pm')!.roleId;
    const workerId = first.roleAddressesByKey.get('worker')!.roleId;
    expect(first.relations.map(edge => [edge.relation.kind, edge.relation.from, edge.relation.to])).toEqual([
      ['supervises', { kind: 'role', id: 'raw' }, { kind: 'role', id: leaderId }],
      ['supervises', { kind: 'role', id: leaderId }, { kind: 'role', id: pmId }],
      ['supervises', { kind: 'role', id: pmId }, { kind: 'role', id: workerId }],
    ]);

    // Zero credential grants or transport rows are produced during world instantiation.
    expect(first.rows.some(row => row.ref.domain.startsWith('privacy.'))).toBe(false);
    expect(first.rows.some(row => row.ref.domain.startsWith('conversations.'))).toBe(false);
  });

  it('instantiates the unpublished zero-node peer world preset with world-only scope and zero business/edges/grants', () => {
    const flat = instantiateWorldPreset(minimalPeerWorldPreset, { world: worldA, office });

    // Test preset is NOT published and has no product selection entry.
    expect(publishedWorldPresets.map(p => p.id)).toEqual(['default']);
    expect(resolvePublishedWorldPreset('default').id).toBe('default');
    expect(() => resolvePublishedWorldPreset('test-flat')).toThrowError(/Published world preset not found/);

    expect(flat.nodes).toEqual([]);
    expect(flat.relations).toEqual([]);
    expect(flat.preset.nodeKinds).toEqual([]);
    expect(flat.preset.budgetNodeKinds).toEqual([]);
    expect(flat.preset.credentialNodeKinds).toEqual([]);
    expect(flat.preset.credentialRoot).toBe('world');

    // Built-in RAW exists with world default text and NO overlay from company preset.
    expect(flat.raw.address).toEqual({ ...worldA, roleId: 'raw' });
    expect(flat.raw.overlayProvenance).toBeUndefined();
    expect(flat.raw.organization.settings?.prompt).toBe(BUILTIN_RAW_DEFAULT_PROMPT);

    // Two peer roles exist with distinct stable addresses bound directly to world scope.
    expect(flat.roles.map(role => role.localKey)).toEqual(['peer-a', 'peer-b']);
    for (const role of flat.roles) {
      expect(role.executionScope).toEqual({ scope: 'world', worldId: worldA.worldId });
      expect(role.provenance).toEqual({
        kind: 'role',
        roleId: role.id,
        origin: 'preset',
        presetId: 'test-flat',
        presetVersion: 1,
        roleKey: role.localKey,
      });
    }
    expect(flat.roles[0]!.id).not.toBe(flat.roles[1]!.id);
    expect(flat.rows.some(row => row.ref.domain === 'organization.business' || row.ref.domain === 'organization.node')).toBe(false);
    expect(flat.rows.some(row => row.ref.domain === 'organization.relation')).toBe(false);
    expect(flat.rows.some(row => row.ref.domain.startsWith('privacy.'))).toBe(false);

    // Scope capability checks: world budget & world credential grant allowed only when declared.
    expect(canCarryBudgetLimit(flat.world.installedPresets, { kind: 'world' })).toBe(true);
    expect(canCarryCredentialGrant(flat.world.installedPresets, { kind: 'world' })).toBe(true);

    const companyWorld = instantiateWorldPreset(defaultWorldPreset, { world: worldB, office });
    expect(canCarryBudgetLimit(companyWorld.world.installedPresets, { kind: 'world' })).toBe(true);
    expect(canCarryCredentialGrant(companyWorld.world.installedPresets, { kind: 'world' })).toBe(false);
    expect(canNodeCarryExecutionScope(companyWorld.world.installedPresets, 'default', 'business')).toBe(true);
    expect(canNodeCarryExecutionScope(companyWorld.world.installedPresets, 'default', 'department')).toBe(false);
    expect(canCarryBudgetLimit(companyWorld.world.installedPresets, { kind: 'node', presetId: 'default', nodeKind: 'department' })).toBe(false);
    expect(canCarryCredentialGrant(companyWorld.world.installedPresets, { kind: 'node', presetId: 'default', nodeKind: 'department' })).toBe(false);
  });

  it('handles multi-carrier node kinds and reads provenance directly from an empty world with zero transport rows', () => {
    const instantiated = instantiateWorldPreset(multiCarrierWorldPreset, { world: worldA, office });
    let rows = [...instantiated.rows];
    let reader = emptyWorldReader(worldA, rows);

    const bizId = instantiated.nodeIdsByKey.get('biz')!;
    const deptId = instantiated.nodeIdsByKey.get('dept')!;
    const costId = instantiated.nodeIdsByKey.get('cost-center')!;
    const vaultId = instantiated.nodeIdsByKey.get('vault-scope')!;

    expect(readNodeScopeCapabilities(reader, bizId)).toMatchObject({
      canCarryExecutionScope: true, canCarryBudget: true, canCarryCredential: true,
    });
    expect(readNodeScopeCapabilities(reader, deptId)).toMatchObject({
      canCarryExecutionScope: false, canCarryBudget: false, canCarryCredential: false,
    });
    expect(readNodeScopeCapabilities(reader, costId)).toMatchObject({
      canCarryExecutionScope: true, canCarryBudget: true, canCarryCredential: false,
    });
    expect(readNodeScopeCapabilities(reader, vaultId)).toMatchObject({
      canCarryExecutionScope: true, canCarryBudget: false, canCarryCredential: true,
    });

    // Register a freely created non-preset role and a custom department node without passing preset version.
    const customRole = stampCreatedMember(reader, {
      kind: 'role',
      id: 'researcher',
      displayName: '研究员',
      executionScope: { scope: 'business', worldId: worldA.worldId, businessId: bizId },
      responsibility: '独立分析世界材料',
    });
    expect(customRole.provenance).toEqual({
      kind: 'role',
      roleId: 'researcher',
      origin: 'custom',
      presetId: 'test-multi-carrier',
      presetVersion: 1,
    });
    rows = applyRowWrites(rows, customRole.row);
    reader = emptyWorldReader(worldA, rows);

    // Apply a preset role template explicitly using presetRoleKey, and create a default node without nodeKind.
    const templatedRole = stampCreatedMember(reader, {
      kind: 'role',
      id: 'operator-2',
      displayName: '执行岗二号',
      executionScope: { scope: 'world', worldId: worldA.worldId },
      presetRoleKey: 'operator',
    });
    expect(templatedRole.provenance).toEqual({
      kind: 'role',
      roleId: 'operator-2',
      origin: 'preset',
      presetId: 'test-multi-carrier',
      presetVersion: 1,
      roleKey: 'operator',
    });
    const customNode = stampCreatedMember(reader, {
      kind: 'node',
      id: 'extra-biz',
      displayName: '新增业务',
      executionScope: { scope: 'business', worldId: worldA.worldId, businessId: 'extra-biz' },
    });
    expect(customNode.provenance).toEqual({
      kind: 'node',
      nodeId: 'extra-biz',
      origin: 'custom',
      presetId: 'test-multi-carrier',
      presetVersion: 1,
      nodeKind: 'business',
    });
    rows = applyRowWrites(applyRowWrites(rows, templatedRole.row), customNode.row);
    reader = emptyWorldReader(worldA, rows);

    // Read provenance directly from the empty world (no conversations, no deliveries, no outbox).
    expect(readPresetProvenance(reader, { kind: 'world', id: worldA.worldId })).toEqual({
      kind: 'world',
      worldId: worldA.worldId,
      builtinRawRoleId: 'raw',
      installedPresets: [{ presetId: 'test-multi-carrier', version: 1 }],
    });
    expect(readPresetProvenance(reader, { kind: 'role', id: 'raw' })).toEqual({
      kind: 'role',
      roleId: 'raw',
      origin: 'builtin',
      owner: 'world',
    });
    expect(readPresetProvenance(reader, { kind: 'role', id: 'researcher' })).toEqual(customRole.provenance);
    expect(readPresetProvenance(reader, { kind: 'role', id: 'operator-2' })).toEqual(templatedRole.provenance);
    expect(readPresetProvenance(reader, { kind: 'node', id: bizId })).toEqual(instantiated.nodes[0]!.provenance);
    expect(readPresetProvenance(reader, { kind: 'node', id: 'extra-biz' })).toEqual(customNode.provenance);
    expect(readWorldRelationsProvenance(reader)).toEqual([
      {
        relation: instantiated.relations[0]!.relation,
        origin: 'preset',
        presetId: 'test-multi-carrier',
        presetVersion: 1,
        relationKey: 'dept-operator',
      },
    ]);
    expect(readPresetProvenance(reader, { kind: 'world', id: 'foreign-world' })).toBeUndefined();
    expect(readPresetProvenance(reader, { kind: 'role', id: 'missing' })).toBeUndefined();
  });

  it('reads company RAW overlay provenance from an empty world and keeps custom role stamping working in minimal worlds', () => {
    const companyWorld = instantiateWorldPreset(defaultWorldPreset, { world: worldA, office });
    const companyReader = emptyWorldReader(worldA, companyWorld.rows);
    expect(readPresetProvenance(companyReader, { kind: 'role', id: 'raw' })).toMatchObject({
      kind: 'role',
      roleId: 'raw',
      origin: 'builtin',
      owner: 'world',
      rawOverlay: {
        origin: 'preset',
        presetId: 'default',
        presetVersion: defaultWorldPreset.version,
      },
    });
    expect(readWorldRelationsProvenance(companyReader)).toHaveLength(3);

    const flatWorld = instantiateWorldPreset(minimalPeerWorldPreset, { world: worldB, office });
    const flatReader = emptyWorldReader(worldB, flatWorld.rows);
    const customInFlat = stampCreatedMember(flatReader, {
      kind: 'role',
      id: 'helper',
      displayName: '协作助手',
      executionScope: { scope: 'world', worldId: worldB.worldId },
    });
    expect(customInFlat.provenance).toEqual({
      kind: 'role',
      roleId: 'helper',
      origin: 'custom',
      presetId: 'test-flat',
      presetVersion: 1,
    });
    // Cannot create a node in a world whose preset declares no nodeKinds.
    expect(() => stampCreatedMember(flatReader, {
      kind: 'node',
      id: 'illegal-node',
      displayName: '非法节点',
      executionScope: { scope: 'world', worldId: worldB.worldId },
    })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.nodeKind' }));
  });

  it('enforces append-only installedPresets, built-in RAW identity invariants, and strict preset validation', () => {
    const first = instantiateWorldPreset(defaultWorldPreset, { world: worldA, office });
    // Re-installing the exact same preset is idempotent.
    const same = installPreset(first.world.installedPresets, defaultWorldPreset);
    expect(same).toHaveLength(1);

    // Adding a second preset appends without removing or modifying the first.
    const added = installPreset(same, {
      id: 'addon-review',
      version: 1,
      nodeKinds: [],
      budgetNodeKinds: [],
      credentialNodeKinds: [],
      nodes: [],
      roles: [{ key: 'auditor', displayName: 'Auditor' }],
      relations: [],
    });
    expect(added.map(entry => entry.presetId)).toEqual(['default', 'addon-review']);
    assertInstalledPresetsPreserved(same, added);

    // Replacing an existing preset ID with a different version or manifest fails.
    expect(() => installPreset(added, { ...defaultWorldPreset, version: 4 }))
      .toThrowError(expect.objectContaining({ code: 'WRITE_CONFLICT', location: 'installedPresets' }));
    expect(() => assertInstalledPresetsPreserved(added, same))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'installedPresets' }));
    expect(() => assertInstalledPresetsPreserved(added, [added[1]!, added[0]!]))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'installedPresets' }));

    // Built-in RAW allows editing text/settings, but forbids archiving, renaming, scope changes, or private tags.
    expect(isBuiltinRawSubject(first.raw.subject)).toBe(true);
    const validRawEdit: OrganizationObject = {
      ...first.raw.organization,
      version: 2,
      values: { ...first.raw.organization.values, responsibility: '更新后的管家职责' },
      settings: { prompt: '老板修改后的提醒文字' },
      settingsVersion: 2,
    };
    expect(() => assertBuiltinRawIntact(validRawEdit, worldA.worldId)).not.toThrow();
    expect(() => assertBuiltinRawIntact({ ...validRawEdit, archived: true }, worldA.worldId))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.subject' }));
    expect(() => assertBuiltinRawIntact({
      ...validRawEdit,
      values: { ...validRawEdit.values, displayName: 'Renamed' },
    }, worldA.worldId)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.displayName' }));
    expect(() => assertBuiltinRawIntact({
      ...validRawEdit,
      values: { ...validRawEdit.values, executionScope: { scope: 'business', worldId: worldA.worldId, businessId: 'b1' } },
    }, worldA.worldId)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.executionScope' }));
    expect(() => assertBuiltinRawIntact({
      ...validRawEdit,
      values: { ...validRawEdit.values, permissionTags: ['owner-private'] },
    }, worldA.worldId)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.permissionTags' }));

    // Strict manifest validation rejections.
    const badInputs: Array<[unknown, string]> = [
      [{ ...minimalPeerWorldPreset, id: '' }, 'preset.id'],
      [{ ...minimalPeerWorldPreset, version: 0 }, 'preset.version'],
      [{ ...minimalPeerWorldPreset, budgetNodeKinds: ['undeclared'] }, 'preset.budgetNodeKinds[0]'],
      [{ ...minimalPeerWorldPreset, credentialRoot: 'node' }, 'preset.credentialRoot'],
      [{ ...defaultWorldPreset, roles: [...defaultWorldPreset.roles, { key: 'raw', displayName: 'Fake' }] }, 'preset.roles[3].key'],
      [{
        ...defaultWorldPreset,
        nodes: [
          ...defaultWorldPreset.nodes,
          { key: 'dept', nodeKind: 'department', displayName: '部门' },
        ],
      }, 'preset.nodes[1].executionScope'],
      [{
        ...defaultWorldPreset,
        nodes: [
          ...defaultWorldPreset.nodes,
          { key: 'dept', nodeKind: 'department', displayName: '部门', executionScope: { kind: 'node', nodeKey: 'business' } },
        ],
        roles: [
          ...defaultWorldPreset.roles,
          { key: 'dept-role', displayName: '部门岗', executionScope: { kind: 'node', nodeKey: 'dept' } },
        ],
      }, 'preset.roles[3].executionScope.nodeKey'],
      [{
        ...minimalPeerWorldPreset,
        rawOverlay: { prompt: '有效提示', displayName: 'NotRAW' },
      }, 'preset.rawOverlay.displayName'],
      [{
        ...minimalPeerWorldPreset,
        rawOverlay: {},
      }, 'preset.rawOverlay'],
      [{
        ...minimalPeerWorldPreset,
        roles: [{ key: 'peer-a', displayName: 'Peer A', permissionTags: ['owner.private'] }],
      }, 'preset.roles[0].permissionTags[0]'],
      [{
        ...minimalPeerWorldPreset,
        relations: [{ kind: 'supervises', from: { kind: 'role', key: 'peer-a' }, to: { kind: 'role', key: 'missing' } }],
      }, 'preset.relations[0].to.key'],
    ];
    for (const [candidate, location] of badInputs) {
      assert.throws(
        () => parseWorldPreset(candidate),
        (error: unknown) => (error as { code?: string; location?: string }).code === 'INVALID_ARGUMENT' &&
          (error as { location?: string }).location === location,
      );
    }

    // Member stamping rejects using department nodes as execution scope or overwriting RAW.
    const withDept = instantiateWorldPreset(multiCarrierWorldPreset, { world: worldA, office });
    const deptReader = emptyWorldReader(worldA, withDept.rows);
    const deptId = withDept.nodeIdsByKey.get('dept')!;
    expect(() => stampCreatedMember(deptReader, {
      kind: 'role',
      id: 'bad-scope-role',
      displayName: '越权范围岗',
      executionScope: { scope: 'business', worldId: worldA.worldId, businessId: deptId },
    })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.businessId' }));
    expect(() => stampCreatedMember(deptReader, {
      kind: 'node',
      id: 'self-dept',
      nodeKind: 'department',
      displayName: '自定范围部门',
      executionScope: { scope: 'business', worldId: worldA.worldId, businessId: 'self-dept' },
    })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.businessId' }));
    expect(() => stampCreatedMember(deptReader, {
      kind: 'role',
      id: 'raw',
      displayName: 'RAW',
      executionScope: { scope: 'world', worldId: worldA.worldId },
    })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));
  });
});
