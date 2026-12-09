import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import type { WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { OrganizationObject } from '@rawdesk/contracts/organization';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import {
  organizationObject,
  validateOrganizationValues,
  type OrganizationReader,
  type OrganizationRow,
} from '../../../src/relations.js';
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
  stampCreatedMember,
  type WorldPreset,
  type WorldRowWrite,
} from '../../../src/world-preset.js';
import { minimalPeerWorldPreset, multiCarrierWorldPreset } from './test-presets.js';

const validateOrgObjectSchema = getValidator('#/definitions/OrganizationObject');
const validateOrgRelationSchema = getValidator('#/definitions/OrganizationRelation');

// Fixed SHA-256 deterministic identity literals (never computed inside the test via production code).
const DEFAULT_ALPHA_BUSINESS_NODE_ID = 'f26b9eb33028d40bc0a7623ebd856473556828077e4c87b3ce47b352aec033ec';
const DEFAULT_ALPHA_LEADER_ROLE_ID = 'd6cb030302d16d1e355d8586550daebb49d1c5583358819372db41ae0a7977e5';
const DEFAULT_ALPHA_PM_ROLE_ID = '34f47d571705797b6b5604c9a0cc7ccdd435952012d5d5bf9cd029be5971ec97';
const DEFAULT_ALPHA_WORKER_ROLE_ID = '403722aa4d007475c9f4615e05bea24742f46808e29ced182605e32da72356f6';
const DEFAULT_ALPHA_REL_RAW_LEADER_ID = 'a8d98a9760c85a721c07c5f0609b196f77d7326ce1e82f5a7bde767f7c962c25';
const DEFAULT_ALPHA_REL_LEADER_PM_ID = 'b1ba8835f1363eb5d2cf291210781f471f6d30310863b2f02cfc5d46fceabf5b';
const DEFAULT_ALPHA_REL_PM_WORKER_ID = 'b60dcd3e85155518189542ccbe03ba4cb93ab4962a691042f56dda7458da5f1e';

const DEFAULT_BETA_BUSINESS_NODE_ID = '084f37fe42b0d5a510d2e19f6d981c74a050f41ea736d7106933883c02e58331';
const DEFAULT_BETA_LEADER_ROLE_ID = 'f8d0d087e0b6fd03c1a73df3df4fe1e9d7f160c33de4b6abdb87ac85f731e310';
const DEFAULT_BETA_REL_RAW_LEADER_ID = '9b0fcb313dbfa2a225c388ec6bc53d6f84e5b3c9ff439cd474a6742baa2b4668';

const ISO_ALPHA_NODE_LEAD_ID = '11174f39d34511379c3d0270004393917e5752b5ef9fc0fa7aa738e492a16d8c';
const ISO_ALPHA_ROLE_LEAD_ID = '4b9252240767bdc1a06be269fb740539f1e18f86acedcb91b5821a4313b5f6a9';
const ISO_ALPHA_OTHER_ROLE_LEAD_ID = '76e30ec2c13d374d225048f54764967aa6689a183a2674ee85f7f2a34e471ad1';
const MULTI_ALPHA_DEPT_OP_REL_ID = 'bbe9b10891b8709d3a91d80fbf43cfd6c3bd42777c2eb5e96fd44d02060afd3c';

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

function assertOrganizationValid(reader: OrganizationReader, objects: readonly OrganizationObject[], relations: readonly unknown[]) {
  for (const obj of objects) {
    expect(validateOrgObjectSchema(obj), JSON.stringify(validateOrgObjectSchema.errors)).toBe(true);
    expect(validateOrganizationValues(reader, obj.subject, obj.values)).toBeUndefined();
    expect(organizationObject(reader, obj.subject)).toEqual(obj);
  }
  for (const relation of relations) {
    expect(validateOrgRelationSchema(relation), JSON.stringify(validateOrgRelationSchema.errors)).toBe(true);
  }
}

const instance = { deviceId: 'mac-host', instanceId: 'dev-1' };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'world-office', relativePath: '.' };
const worldA: WorldAddress = { ...instance, worldId: 'world-alpha' };
const worldB: WorldAddress = { ...instance, worldId: 'world-beta' };

describe('world-preset parsing, instantiation, and provenance', () => {
  it('instantiates default company preset with literal stable IDs, cross-world/kind isolation, and single key names', () => {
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

    // Built-in RAW identity and default text belong to the world; overlay carries preset provenance.
    expect(first.raw.id).toBe(BUILTIN_RAW_ROLE_ID);
    expect(first.raw.address).toEqual({ ...worldA, roleId: 'raw' });
    expect(first.raw.ownerConversationId).toBe(BUILTIN_RAW_OWNER_CONVERSATION_ID);
    expect(first.raw.identityProvenance).toEqual({ origin: 'builtin', owner: 'world' });
    expect(first.raw.defaultTextProvenance).toEqual({ origin: 'builtin', owner: 'world' });
    expect(first.raw.overlayProvenance).toMatchObject({
      origin: 'preset',
      presetId: 'default',
      presetVersion: 3,
    });
    expect(first.raw.organization.values.displayName).toBe(BUILTIN_RAW_DISPLAY_NAME);
    expect(first.raw.organization.values.executionScope).toEqual({ scope: 'world', worldId: worldA.worldId });
    expect(first.raw.organization.values.responsibility).toBe(BUILTIN_RAW_DEFAULT_RESPONSIBILITY);
    expect(first.raw.organization.values.permissionTags).toBeUndefined();
    expect(first.raw.organization.settings?.prompt).toContain(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(first.raw.organization.settings?.prompt).toContain(first.raw.overlayProvenance!.prompt);

    // Preset business node resolved to expected literal ID in world-alpha and differs from world-beta.
    expect(first.nodes).toHaveLength(1);
    const biz = first.nodes[0]!;
    expect(biz.id).toBe(DEFAULT_ALPHA_BUSINESS_NODE_ID);
    expect(otherWorld.nodes[0]!.id).toBe(DEFAULT_BETA_BUSINESS_NODE_ID);
    expect(biz.executionScope).toEqual({ scope: 'node', worldId: worldA.worldId, scopeId: DEFAULT_ALPHA_BUSINESS_NODE_ID });
    expect(biz.roots).toEqual({ preferredRoot: office, roots: [{ kind: 'folder', workspace: office }] });
    expect(biz.provenance).toEqual({
      kind: 'node',
      nodeId: DEFAULT_ALPHA_BUSINESS_NODE_ID,
      origin: 'preset',
      presetId: 'default',
      presetVersion: 3,
      nodeKind: 'business',
      nodeKey: 'business',
    });

    // Preset roles resolved to expected literal IDs and stable addresses.
    expect(first.roles.map(role => [role.localKey, role.id])).toEqual([
      ['leader', DEFAULT_ALPHA_LEADER_ROLE_ID],
      ['pm', DEFAULT_ALPHA_PM_ROLE_ID],
      ['worker', DEFAULT_ALPHA_WORKER_ROLE_ID],
    ]);
    expect(otherWorld.roles[0]!.id).toBe(DEFAULT_BETA_LEADER_ROLE_ID);
    for (const role of first.roles) {
      expect(role.address).toEqual({ ...worldA, roleId: role.id });
      expect(role.ownerConversationId).toBe(`owner/${role.id}`);
      expect(role.executionScope).toEqual({ scope: 'node', worldId: worldA.worldId, scopeId: DEFAULT_ALPHA_BUSINESS_NODE_ID });
      expect(role.provenance).toEqual({
        kind: 'role',
        roleId: role.id,
        origin: 'preset',
        presetId: 'default',
        presetVersion: 3,
        roleKey: role.localKey,
      });
      expect(role.organization.values.permissionTags).toBeUndefined();
    }

    // Relations resolve to literal stable relationIds and distinct endpoints across worlds.
    expect(first.relations.map(edge => [edge.relation.relationId, edge.relation.kind, edge.relation.from, edge.relation.to])).toEqual([
      [DEFAULT_ALPHA_REL_RAW_LEADER_ID, 'link', { kind: 'role', id: 'raw' }, { kind: 'role', id: DEFAULT_ALPHA_LEADER_ROLE_ID }],
      [DEFAULT_ALPHA_REL_LEADER_PM_ID, 'link', { kind: 'role', id: DEFAULT_ALPHA_LEADER_ROLE_ID }, { kind: 'role', id: DEFAULT_ALPHA_PM_ROLE_ID }],
      [DEFAULT_ALPHA_REL_PM_WORKER_ID, 'link', { kind: 'role', id: DEFAULT_ALPHA_PM_ROLE_ID }, { kind: 'role', id: DEFAULT_ALPHA_WORKER_ROLE_ID }],
    ]);
    expect(otherWorld.relations[0]!.relation.relationId).toBe(DEFAULT_BETA_REL_RAW_LEADER_ID);

    // Same local key under different object kind (node vs role) or different presetId yields distinct IDs.
    const sameKeyWorld = instantiateWorldPreset(
      {
        id: 'test-key-iso',
        version: 1,
        nodeKinds: ['business'],
        budgetNodeKinds: ['business'],
        credentialNodeKinds: [],
        nodes: [{ key: 'lead', nodeKind: 'business', displayName: 'Lead Node' }],
        roles: [{ key: 'lead', displayName: 'Lead Role' }],
        relations: [],
      },
      { world: worldA, office },
    );
    const otherPresetSameKey = instantiateWorldPreset(
      {
        id: 'test-key-iso-2',
        version: 1,
        nodeKinds: [],
        budgetNodeKinds: [],
        credentialNodeKinds: [],
        nodes: [],
        roles: [{ key: 'lead', displayName: 'Lead Role 2' }],
        relations: [],
      },
      { world: worldA, office },
    );
    expect(sameKeyWorld.nodes[0]!.id).toBe(ISO_ALPHA_NODE_LEAD_ID);
    expect(sameKeyWorld.roles[0]!.id).toBe(ISO_ALPHA_ROLE_LEAD_ID);
    expect(otherPresetSameKey.roles[0]!.id).toBe(ISO_ALPHA_OTHER_ROLE_LEAD_ID);

    // Persisted rows store unified `key` (no `roleKey` / `relationKey` aliases, no `relationSources` copy) and pass contract schemas.
    const worldRow = first.rows.find(row => row.ref.domain === 'organization.world')!;
    expect('relationSources' in worldRow.next.value).toBe(false);
    for (const row of first.rows.filter(r => r.ref.domain === 'organization.role' && r.ref.id !== 'raw')) {
      expect(typeof row.next.value.key).toBe('string');
      expect('roleKey' in row.next.value).toBe(false);
    }
    for (const row of first.rows.filter(r => r.ref.domain === 'organization.relation')) {
      expect('relationKey' in row.next.value).toBe(false);
    }
    expect(first.rows.some(row => row.ref.domain.startsWith('privacy.'))).toBe(false);
    expect(first.rows.some(row => row.ref.domain.startsWith('conversations.'))).toBe(false);

    const reader = emptyWorldReader(worldA, first.rows);
    assertOrganizationValid(
      reader,
      [first.world.organization, first.raw.organization, ...first.nodes.map(n => n.organization), ...first.roles.map(r => r.organization)],
      first.relations.map(r => r.relation),
    );
  });

  it('instantiates the unpublished zero-node peer world preset and validates relation endpoint and key namespace rules', () => {
    const flat = instantiateWorldPreset(minimalPeerWorldPreset, { world: worldA, office });

    // Test preset is NOT published and has no product selection entry.
    expect(publishedWorldPresets.map(p => p.id)).toEqual(['default']);
    expect(resolvePublishedWorldPreset('default').id).toBe('default');
    expect(() => resolvePublishedWorldPreset('test-flat')).toThrowError(/Published world preset not found/);

    expect(flat.nodes).toEqual([]);
    expect(flat.relations).toEqual([]);
    expect(flat.preset.credentialRoot).toBe('world');
    expect(flat.raw.overlayProvenance).toBeUndefined();
    expect(flat.raw.organization.settings?.prompt).toBe(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(flat.roles.map(role => role.localKey)).toEqual(['peer-a', 'peer-b']);
    for (const role of flat.roles) {
      expect(role.executionScope).toEqual({ scope: 'world', worldId: worldA.worldId });
    }
    expect(flat.rows.some(row => row.ref.domain === 'organization.business' || row.ref.domain === 'organization.relation')).toBe(false);
    expect(flat.rows.some(row => row.ref.domain.startsWith('privacy.'))).toBe(false);

    assertOrganizationValid(
      emptyWorldReader(worldA, flat.rows),
      [flat.world.organization, flat.raw.organization, ...flat.roles.map(r => r.organization)],
      [],
    );

    // Keyed relation whose literal key matches an unkeyed relation signature coexists without signature collision.
    const unkeyedSigCollisionCheck: WorldPreset = {
      ...minimalPeerWorldPreset,
      relations: [
        { kind: 'owns', from: { kind: 'world' }, to: { kind: 'role', key: 'peer-a' } },
        { key: '["owns","world","world","role","peer-a"]', kind: 'owns', from: { kind: 'world' }, to: { kind: 'role', key: 'peer-a' } },
      ],
    };
    const bothRelations = instantiateWorldPreset(unkeyedSigCollisionCheck, { world: worldA, office });
    expect(bothRelations.relations).toHaveLength(2);
    expect(bothRelations.relations[0]!.relation.relationId).not.toBe(bothRelations.relations[1]!.relation.relationId);
    expect(bothRelations.rows.filter(r => r.ref.domain === 'organization.relation').map(r => r.next.value.key)).toEqual([
      undefined,
      '["owns","world","world","role","peer-a"]',
    ]);
    assertOrganizationValid(
      emptyWorldReader(worldA, bothRelations.rows),
      [bothRelations.world.organization, bothRelations.raw.organization, ...bothRelations.roles.map(r => r.organization)],
      bothRelations.relations.map(r => r.relation),
    );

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

  it('stamps preset templates, custom roles, credential-only nodes, and reads provenance directly from empty worlds', () => {
    const richTemplatePreset: WorldPreset = {
      id: 'rich-template',
      version: 2,
      nodeKinds: ['department', 'vault'],
      budgetNodeKinds: [],
      credentialNodeKinds: ['vault'],
      nodes: [{ key: 'vault-1', nodeKind: 'vault', displayName: '默认凭据域', rules: '不编造缺失凭据。' }],
      roles: [
        {
          key: 'auditor',
          displayName: '合规审计',
          executionScope: { kind: 'node', nodeKey: 'vault-1' },
          responsibility: '核查所有变更依据',
          prompt: '核查提交与凭据记录。',
          contextHint: '先读原始记录再下结论。',
          escalationHint: '发现违规直接回报老板。',
          soul: '严谨客观。',
          permissionTags: ['audit-read'],
        },
      ],
      relations: [],
    };
    const richInit = instantiateWorldPreset(richTemplatePreset, { world: worldB, office });
    expect(richInit.nodes[0]?.organization.settings).toEqual({
      businessRules: '不编造缺失凭据。',
    });
    assertOrganizationValid(
      emptyWorldReader(worldB, richInit.rows),
      [
        richInit.world.organization,
        richInit.raw.organization,
        ...richInit.nodes.map(node => node.organization),
        ...richInit.roles.map(role => role.organization),
      ],
      richInit.relations.map(r => r.relation),
    );
    expect(() =>
      parseWorldPreset({
        ...richTemplatePreset,
        roles: [{ ...richTemplatePreset.roles[0]!, businessRules: '不编造缺失凭据。' } as never],
      }),
    ).toThrow(/roles\[0\]\.businessRules|businessRules/);

    // Multi-preset world: minimalPeerWorldPreset (no nodeKinds) first, richTemplatePreset (credential-only) appended second.
    const flatInit = instantiateWorldPreset(minimalPeerWorldPreset, { world: worldA, office });
    const installedBoth = installPreset(flatInit.world.installedPresets, richTemplatePreset);
    let rows = flatInit.rows.map(row =>
      row.ref.domain === 'organization.world'
        ? { ...row, next: { ...row.next, value: { ...row.next.value, installedPresets: installedBoth } } }
        : row,
    );
    let reader = emptyWorldReader(worldA, rows);

    // Creating a self-scoped node without presetId or nodeKind selects the preset with carrier nodeKinds and defaults to credentialNodeKinds[0].
    const vaultNode = stampCreatedMember(reader, {
      kind: 'node',
      id: 'vault-auto',
      displayName: '自动凭据节点',
      executionScope: { scope: 'node', worldId: worldA.worldId, scopeId: 'vault-auto' },
    });
    expect(vaultNode.provenance).toEqual({
      kind: 'node',
      nodeId: 'vault-auto',
      origin: 'custom',
      presetId: 'rich-template',
      presetVersion: 2,
      nodeKind: 'vault',
    });
    rows = [...rows, vaultNode.row];
    reader = emptyWorldReader(worldA, rows);

    // Apply presetRoleKey WITHOUT overrides: inherits responsibility, permissionTags, and RoleSettings (soul/prompt).
    const inheritedRole = stampCreatedMember(reader, {
      kind: 'role',
      id: 'auditor-1',
      displayName: '审计一号',
      executionScope: { scope: 'node', worldId: worldA.worldId, scopeId: 'vault-auto' },
      presetRoleKey: 'auditor',
    });
    expect(inheritedRole.provenance).toEqual({
      kind: 'role',
      roleId: 'auditor-1',
      origin: 'preset',
      presetId: 'rich-template',
      presetVersion: 2,
      roleKey: 'auditor',
    });
    expect(inheritedRole.organization.values.responsibility).toBe('核查所有变更依据');
    expect(inheritedRole.organization.values.permissionTags).toEqual(['audit-read']);
    expect(inheritedRole.organization.settings).toEqual({
      soul: '严谨客观。',
      prompt: '核查提交与凭据记录。\n先读原始记录再下结论。\n发现违规直接回报老板。',
    });
    expect(inheritedRole.row.next.value.key).toBe('auditor');
    expect('roleKey' in inheritedRole.row.next.value).toBe(false);

    // Apply presetRoleKey WITH responsibility & cleared permissionTags overrides while inheriting template settings.
    const overriddenRole = stampCreatedMember(reader, {
      kind: 'role',
      id: 'auditor-2',
      displayName: '审计二号',
      executionScope: { scope: 'world', worldId: worldA.worldId },
      presetRoleKey: 'auditor',
      responsibility: '专责外发审计',
      permissionTags: [],
    });
    expect(overriddenRole.organization.values.responsibility).toBe('专责外发审计');
    expect(overriddenRole.organization.values.permissionTags).toBeUndefined();
    expect(overriddenRole.organization.settings).toEqual(inheritedRole.organization.settings);

    // Custom non-preset role keeps provenance in `source` and reads back cleanly.
    const customRole = stampCreatedMember(reader, {
      kind: 'role',
      id: 'helper',
      displayName: '协作助手',
      executionScope: { scope: 'world', worldId: worldA.worldId },
    });
    expect(customRole.provenance).toEqual({
      kind: 'role',
      roleId: 'helper',
      origin: 'custom',
      presetId: 'test-flat',
      presetVersion: 1,
    });
    expect(customRole.row.next.value.origin).toBe('custom');
    expect(customRole.row.next.value.source).toEqual({ origin: 'custom', presetId: 'test-flat', presetVersion: 1 });
    expect('key' in customRole.row.next.value).toBe(false);
    expect('presetId' in customRole.row.next.value).toBe(false);

    rows = [...rows, inheritedRole.row, overriddenRole.row, customRole.row];
    reader = emptyWorldReader(worldA, rows);
    assertOrganizationValid(
      reader,
      [vaultNode.organization, inheritedRole.organization, overriddenRole.organization, customRole.organization],
      [],
    );

    // Verify defaultWorldPreset 'worker' template inheritance too, plus empty world provenance lookups.
    const company = instantiateWorldPreset(defaultWorldPreset, { world: worldB, office });
    const companyReader = emptyWorldReader(worldB, company.rows);
    const stampedWorker = stampCreatedMember(companyReader, {
      kind: 'role',
      id: 'worker-2',
      displayName: '二号执行',
      executionScope: { scope: 'node', worldId: worldB.worldId, scopeId: DEFAULT_BETA_BUSINESS_NODE_ID },
      presetRoleKey: 'worker',
    });
    expect(stampedWorker.organization.values.responsibility).toBe('自己执行领到的工作，把成果交回交办岗位。');
    expect(stampedWorker.organization.settings?.prompt).toContain('本预设中 Worker 是执行末端。');
    expect(readPresetProvenance(companyReader, { kind: 'role', id: 'raw' })).toMatchObject({
      kind: 'role',
      roleId: 'raw',
      origin: 'builtin',
      owner: 'world',
      rawOverlay: { origin: 'preset', presetId: 'default', presetVersion: 3 },
    });
    expect(readWorldRelationsProvenance(companyReader)).toHaveLength(3);

    // Multi-carrier capabilities & direct provenance reads in empty world.
    const multi = instantiateWorldPreset(multiCarrierWorldPreset, { world: worldA, office });
    const multiReader = emptyWorldReader(worldA, multi.rows);
    const bizId = multi.nodeIdsByKey.get('biz')!;
    const deptId = multi.nodeIdsByKey.get('dept')!;
    expect(readNodeScopeCapabilities(multiReader, bizId)).toMatchObject({
      canCarryExecutionScope: true,
      canCarryBudget: true,
      canCarryCredential: true,
    });
    expect(readNodeScopeCapabilities(multiReader, deptId)).toMatchObject({
      canCarryExecutionScope: false,
      canCarryBudget: false,
      canCarryCredential: false,
    });
    expect(readNodeScopeCapabilities(multiReader, multi.nodeIdsByKey.get('cost-center')!)).toMatchObject({
      canCarryExecutionScope: true,
      canCarryBudget: true,
      canCarryCredential: false,
    });
    expect(readNodeScopeCapabilities(multiReader, multi.nodeIdsByKey.get('vault-scope')!)).toMatchObject({
      canCarryExecutionScope: true,
      canCarryBudget: false,
      canCarryCredential: true,
    });
    expect(readWorldRelationsProvenance(multiReader)).toEqual([
      {
        relation: { ...multi.relations[0]!.relation, relationId: MULTI_ALPHA_DEPT_OP_REL_ID },
        origin: 'preset',
        presetId: 'test-multi-carrier',
        presetVersion: 1,
        relationKey: 'dept-operator',
      },
    ]);

    expect(readPresetProvenance(reader, { kind: 'world', id: worldA.worldId })).toEqual({
      kind: 'world',
      worldId: worldA.worldId,
      builtinRawRoleId: 'raw',
      installedPresets: [
        { presetId: 'test-flat', version: 1 },
        { presetId: 'rich-template', version: 2 },
      ],
    });
    expect(readPresetProvenance(reader, { kind: 'role', id: 'auditor-1' })).toEqual(inheritedRole.provenance);
    expect(readPresetProvenance(reader, { kind: 'role', id: 'helper' })).toEqual(customRole.provenance);
    expect(readPresetProvenance(reader, { kind: 'node', id: 'vault-auto' })).toEqual(vaultNode.provenance);
    expect(readPresetProvenance(reader, { kind: 'world', id: 'foreign-world' })).toBeUndefined();
    expect(readPresetProvenance(reader, { kind: 'role', id: 'missing' })).toBeUndefined();
    expect(readWorldRelationsProvenance(emptyWorldReader(worldA, []))).toEqual([]);
  });

  it('enforces append-only installedPresets, built-in RAW invariants, and rejects invalid scopes, archived/missing-field nodes, and duplicates', () => {
    const first = instantiateWorldPreset(defaultWorldPreset, { world: worldA, office });
    const same = installPreset(first.world.installedPresets, defaultWorldPreset);
    expect(same).toHaveLength(1);

    const addon: WorldPreset = {
      id: 'addon-review',
      version: 1,
      nodeKinds: [],
      budgetNodeKinds: [],
      credentialNodeKinds: [],
      nodes: [],
      roles: [{ key: 'auditor', displayName: 'Auditor' }],
      relations: [],
    };
    const added = installPreset(same, addon);
    expect(added.map(entry => entry.presetId)).toEqual(['default', 'addon-review']);
    assertInstalledPresetsPreserved(same, added);

    // Reject duplicate presetId in installPreset AND in assertInstalledPresetsPreserved (cannot swap or duplicate presetId).
    expect(() => installPreset(added, { ...defaultWorldPreset, version: 4 })).toThrowError(
      expect.objectContaining({ code: 'WRITE_CONFLICT', location: 'installedPresets' }),
    );
    expect(() => assertInstalledPresetsPreserved(added, same)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'installedPresets' }),
    );
    expect(() => assertInstalledPresetsPreserved(added, [added[1]!, added[0]!])).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'installedPresets' }),
    );
    expect(() =>
      assertInstalledPresetsPreserved(same, [
        ...same,
        { presetId: 'default', version: 4, manifest: parseWorldPreset({ ...defaultWorldPreset, version: 4 }) },
      ]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'installedPresets' }));
    expect(() =>
      assertInstalledPresetsPreserved(added, [
        ...added,
        { presetId: 'dup', version: 1, manifest: parseWorldPreset({ ...addon, id: 'dup' }) },
        { presetId: 'dup', version: 2, manifest: parseWorldPreset({ ...addon, id: 'dup', version: 2 }) },
      ]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'installedPresets' }));
    expect(() =>
      assertInstalledPresetsPreserved(same, [
        ...same,
        { presetId: '', version: 1, manifest: same[0]!.manifest },
      ]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'installedPresets' }));

    // Built-in RAW invariants.
    expect(isBuiltinRawSubject(first.raw.subject)).toBe(true);
    const validRawEdit: OrganizationObject = {
      ...first.raw.organization,
      version: 2,
      values: { ...first.raw.organization.values, responsibility: '更新后的管家职责' },
      settings: { prompt: '老板修改后的提醒文字' },
      settingsVersion: 2,
    };
    expect(() => assertBuiltinRawIntact(validRawEdit, worldA.worldId)).not.toThrow();
    expect(() => assertBuiltinRawIntact({ ...validRawEdit, archived: true }, worldA.worldId)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.subject' }),
    );
    expect(() =>
      assertBuiltinRawIntact({ ...validRawEdit, values: { ...validRawEdit.values, displayName: 'Renamed' } }, worldA.worldId),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.displayName' }));
    expect(() =>
      assertBuiltinRawIntact(
        {
          ...validRawEdit,
          values: { ...validRawEdit.values, executionScope: { scope: 'node', worldId: worldA.worldId, scopeId: 'b1' } },
        },
        worldA.worldId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.executionScope' }));
    expect(() =>
      assertBuiltinRawIntact(
        { ...validRawEdit, values: { ...validRawEdit.values, permissionTags: ['owner-private'] } },
        worldA.worldId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.permissionTags' }));

    // Strict manifest validation rejections (including world endpoint keys & duplicate edges).
    const badInputs: Array<[unknown, string]> = [
      [{ ...minimalPeerWorldPreset, id: '' }, 'preset.id'],
      [{ ...minimalPeerWorldPreset, version: 0 }, 'preset.version'],
      [{ ...minimalPeerWorldPreset, budgetNodeKinds: ['undeclared'] }, 'preset.budgetNodeKinds[0]'],
      [{ ...minimalPeerWorldPreset, credentialRoot: 'node' }, 'preset.credentialRoot'],
      [{ ...defaultWorldPreset, roles: [...defaultWorldPreset.roles, { key: 'raw', displayName: 'Fake' }] }, 'preset.roles[3].key'],
      [
        {
          ...defaultWorldPreset,
          nodes: [...defaultWorldPreset.nodes, { key: 'dept', nodeKind: 'department', displayName: '部门' }],
        },
        'preset.nodes[1].executionScope',
      ],
      [
        {
          ...defaultWorldPreset,
          nodes: [
            ...defaultWorldPreset.nodes,
            { key: 'dept', nodeKind: 'department', displayName: '部门', executionScope: { kind: 'node', nodeKey: 'business' } },
          ],
          roles: [
            ...defaultWorldPreset.roles,
            { key: 'dept-role', displayName: '部门岗', executionScope: { kind: 'node', nodeKey: 'dept' } },
          ],
        },
        'preset.roles[3].executionScope.nodeKey',
      ],
      [{ ...minimalPeerWorldPreset, rawOverlay: { prompt: '有效提示', displayName: 'NotRAW' } }, 'preset.rawOverlay.displayName'],
      [{ ...minimalPeerWorldPreset, rawOverlay: {} }, 'preset.rawOverlay'],
      [
        { ...minimalPeerWorldPreset, roles: [{ key: 'peer-a', displayName: 'Peer A', permissionTags: ['owner.private'] }] },
        'preset.roles[0].permissionTags[0]',
      ],
      [
        {
          ...minimalPeerWorldPreset,
          relations: [{ kind: 'link', from: { kind: 'role', key: 'peer-a' }, to: { kind: 'role', key: 'missing' } }],
        },
        'preset.relations[0].to.key',
      ],
      [
        {
          ...minimalPeerWorldPreset,
          relations: [{ kind: 'owns', from: { kind: 'world', key: 'root' }, to: { kind: 'role', key: 'peer-a' } }],
        },
        'preset.relations[0].from.key',
      ],
      [
        {
          ...minimalPeerWorldPreset,
          relations: [
            { kind: 'owns', from: { kind: 'world' }, to: { kind: 'role', key: 'peer-a' } },
            { kind: 'owns', from: { kind: 'world' }, to: { kind: 'role', key: 'peer-a' } },
          ],
        },
        'preset.relations[1]',
      ],
      [
        {
          ...minimalPeerWorldPreset,
          relations: [
            { key: 'dup-edge', kind: 'owns', from: { kind: 'world' }, to: { kind: 'role', key: 'peer-a' } },
            { key: 'dup-edge', kind: 'owns', from: { kind: 'world' }, to: { kind: 'role', key: 'peer-b' } },
          ],
        },
        'preset.relations[1].key',
      ],
    ];
    for (const [candidate, location] of badInputs) {
      assert.throws(
        () => parseWorldPreset(candidate),
        (error: unknown) =>
          (error as { code?: string; location?: string }).code === 'INVALID_ARGUMENT' &&
          (error as { location?: string }).location === location,
      );
    }

    // Archived node, cross-world scope, duplicate id, bogus scope, missing presetId/nodeKind, and invalid IDs/names.
    const archivedRows = first.rows.map(row =>
      row.ref.domain === 'organization.business' && row.ref.id === DEFAULT_ALPHA_BUSINESS_NODE_ID
        ? {
            ...row,
            next: {
              ...row.next,
              value: {
                ...row.next.value,
                organization: { ...(row.next.value.organization as OrganizationObject), archived: true },
              },
            },
          }
        : row,
    );
    const archivedReader = emptyWorldReader(worldA, archivedRows);
    expect(readNodeScopeCapabilities(archivedReader, DEFAULT_ALPHA_BUSINESS_NODE_ID)).toEqual({
      nodeId: DEFAULT_ALPHA_BUSINESS_NODE_ID,
      archived: true,
      presetId: 'default',
      nodeKind: 'business',
      canCarryExecutionScope: false,
      canCarryBudget: false,
      canCarryCredential: false,
    });
    expect(() =>
      stampCreatedMember(archivedReader, {
        kind: 'role',
        id: 'blocked-by-archive',
        displayName: '归档节点下岗位',
        executionScope: { scope: 'node', worldId: worldA.worldId, scopeId: DEFAULT_ALPHA_BUSINESS_NODE_ID },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));

    const companyReader = emptyWorldReader(worldA, first.rows);
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'role',
        id: 'cross-world-role',
        displayName: '跨世界岗位',
        executionScope: { scope: 'world', worldId: worldB.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.worldId' }));
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'role',
        id: DEFAULT_ALPHA_LEADER_ROLE_ID,
        displayName: '重复号岗位',
        executionScope: { scope: 'world', worldId: worldA.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'WRITE_CONFLICT', location: 'params.id' }));
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'role',
        id: 'bad-scope-kind',
        displayName: '非法域',
        executionScope: { scope: 'bogus' as 'node', worldId: worldA.worldId, scopeId: DEFAULT_ALPHA_BUSINESS_NODE_ID },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scope' }));
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'role',
        id: '',
        displayName: '空ID',
        executionScope: { scope: 'world', worldId: worldA.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'role',
        id: 'blank-name',
        displayName: '   ',
        executionScope: { scope: 'world', worldId: worldA.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.displayName' }));
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'node',
        id: 'world',
        displayName: 'Reserved',
        executionScope: { scope: 'world', worldId: worldA.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));

    // Scope node row missing presetId or nodeKind must reject cleanly (no fallback to installed[0]!).
    const legacyRowsWithoutPreset = first.rows.map(row =>
      row.ref.domain === 'organization.business' && row.ref.id === DEFAULT_ALPHA_BUSINESS_NODE_ID
        ? { ...row, next: { ...row.next, value: { world: worldA, organization: row.next.value.organization } } }
        : row,
    );
    expect(() =>
      stampCreatedMember(emptyWorldReader(worldA, legacyRowsWithoutPreset), {
        kind: 'role',
        id: 'missing-node-preset',
        displayName: '缺出处节点下岗位',
        executionScope: { scope: 'node', worldId: worldA.worldId, scopeId: DEFAULT_ALPHA_BUSINESS_NODE_ID },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));

    // Non-carrier department nodes & flat presets reject invalid node creation.
    const withDept = instantiateWorldPreset(multiCarrierWorldPreset, { world: worldA, office });
    const deptReader = emptyWorldReader(worldA, withDept.rows);
    const deptId = withDept.nodeIdsByKey.get('dept')!;
    expect(() =>
      stampCreatedMember(deptReader, {
        kind: 'role',
        id: 'bad-scope-role',
        displayName: '越权范围岗',
        executionScope: { scope: 'node', worldId: worldA.worldId, scopeId: deptId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));
    expect(() =>
      stampCreatedMember(deptReader, {
        kind: 'node',
        id: 'self-dept',
        nodeKind: 'department',
        displayName: '自定范围部门',
        executionScope: { scope: 'node', worldId: worldA.worldId, scopeId: 'self-dept' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));
    const flatReader = emptyWorldReader(worldA, instantiateWorldPreset(minimalPeerWorldPreset, { world: worldA, office }).rows);
    expect(() =>
      stampCreatedMember(flatReader, {
        kind: 'node',
        id: 'illegal-node',
        displayName: '非法节点',
        executionScope: { scope: 'world', worldId: worldA.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.nodeKind' }));
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'role',
        id: 'raw',
        displayName: 'RAW',
        executionScope: { scope: 'world', worldId: worldA.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));
    expect(() =>
      stampCreatedMember(companyReader, {
        kind: 'role',
        id: 'empty-preset-ref',
        displayName: '空模板号',
        executionScope: { scope: 'world', worldId: worldA.worldId },
        presetId: '',
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.presetId' }));
    expect(readNodeScopeCapabilities(companyReader, 'missing-node')).toBeUndefined();
  });
});
