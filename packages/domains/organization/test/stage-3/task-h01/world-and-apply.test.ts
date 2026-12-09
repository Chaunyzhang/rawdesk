import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CreateWorldRequest, InstanceAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { OrganizationApplyParams } from '@rawdesk/contracts/organization';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import {
  applyOrganizationSteps,
  hasActiveOrg,
  readOrg,
  stableOrgEntityId,
  stableOrgObjectId,
} from '../../../src/org.js';
import { organizationObject, organizationRef, type OrganizationReader, type OrganizationRow } from '../../../src/relations.js';
import {
  assertBuiltinRawIntact,
  BUILTIN_RAW_DEFAULT_PROMPT,
  BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
  BUILTIN_RAW_DISPLAY_NAME,
  BUILTIN_RAW_EMPTY_WORLD_PROMPT,
  BUILTIN_RAW_ROLE_ID,
  createEmptyWorld,
  isBuiltinRawSubject,
  readNodeScopeCapabilities,
  scopeCarriesBudget,
  scopeCarriesCredentials,
  scopeCarriesExecution,
  stampCreatedMember,
} from '../../../src/world.js';
import type { OrganizationSubject } from '@rawdesk/contracts/organization';

const validateOrg = getValidator('#/definitions/Org');
const validateApplyResult = getValidator('#/definitions/OrganizationApplyResult');
const validateObj = getValidator('#/definitions/OrganizationObject');

const instance: InstanceAddress = { deviceId: 'dev-h01', instanceId: 'inst-h01' };
const caller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };

function memoryReader(worldId: string, rows: Map<string, OrganizationRow>): OrganizationReader {
  return {
    world: { ...instance, worldId },
    readRow(ref) {
      return rows.get(`${ref.domain}\0${ref.id}`);
    },
  };
}

function applyChangesToMap(rows: Map<string, OrganizationRow>, writes: readonly { ref: { domain: string; id: string }; next: OrganizationRow }[]) {
  for (const write of writes) {
    rows.set(`${write.ref.domain}\0${write.ref.id}`, write.next);
  }
}

describe('Task-H01 empty world creation, verbatim RAW prompt, apply atomicity, and capabilities', () => {
  it('1. creates an empty world containing only world, office, and built-in RAW, rejecting unknown keys via allowedKeys', () => {
    const req: CreateWorldRequest = {
      protocolMajor: 1,
      commandId: 'cmd-empty-world',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    };
    const created = createEmptyWorld(req, caller);
    expect(created.result.world.deviceId).toBe(instance.deviceId);
    expect(created.result.world.instanceId).toBe(instance.instanceId);
    expect(created.result.roles).toHaveLength(1);
    expect(created.result.roles[0]).toEqual({
      address: { ...created.result.world, roleId: BUILTIN_RAW_ROLE_ID },
      displayName: BUILTIN_RAW_DISPLAY_NAME,
    });
    expect(created.changes.rows.map(row => row.ref)).toEqual([
      { domain: 'organization.world', id: created.result.world.worldId },
      { domain: 'organization.role', id: BUILTIN_RAW_ROLE_ID },
    ]);

    const rows = new Map<string, OrganizationRow>();
    applyChangesToMap(rows, created.changes.rows);
    const reader = memoryReader(created.result.world.worldId, rows);
    expect(hasActiveOrg(reader)).toBe(false);
    expect(organizationObject(reader, { kind: 'world', id: created.result.world.worldId })?.values.office).toEqual(office);
    expect(organizationObject(reader, { kind: 'role', id: BUILTIN_RAW_ROLE_ID })).toMatchObject({
      values: {
        displayName: BUILTIN_RAW_DISPLAY_NAME,
        responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
        executionScope: { scope: 'world', worldId: created.result.world.worldId },
      },
      settings: { prompt: BUILTIN_RAW_DEFAULT_PROMPT },
    });

    expect(() =>
      createEmptyWorld(
        { ...req, params: { workspace: office, extraOption: 'unsupported' } } as unknown as CreateWorldRequest,
        caller,
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.extraOption' }));
  });

  it('2. preserves BUILTIN_RAW_DEFAULT_PROMPT byte-for-byte from base + legacy overlay and defines empty-world prompt', () => {
    const baselinePrompt = [
      '你是这个世界的贴身管家 RAW。保持贴身管家口吻，主动跟进事务进展，及时汇报结果并提醒待办、阻塞和需要拍板的事项。',
      '本轮正式回复只进入你与老板的对话（owner/raw）。开工前先向老板说清还缺哪些材料；遇到需要老板判断的冲突或不可逆动作前，先在聊天里汇报做了什么、为什么这样做、结果和风险。',
      '需要细节时再查历史原文，不编造未核实的事实。',
      '',
      '关注这个世界的整体目标和各项业务的进展摘要。要帮手时用 assignments_delegate 派 Worker：一次调用就派出去，老板看得见、能插话，做完会叫醒你；通常不推荐使用厂商原生子代理。派出的临时 Worker 交货后不再需要，就用 occupancy_close 收回。给其他岗位（包括叫醒你的岗位）传结果，用 conversation_send 写明收件人；在群里发言用 conversation_send 的 kind=post。回老板的话：第一句先说结论，办到哪了、要老板做什么。用大白话，不写文件路径、行号、代码里的名字、内部状态名和编号，老板要看再给。多件事分点，每段不超过四句，长的加小标题。Worker 或子代理交回的技术笔记，先消化，再用自己的话转述，不原样转。',
    ].join('\n');

    expect(Buffer.compare(Buffer.from(BUILTIN_RAW_DEFAULT_PROMPT, 'utf8'), Buffer.from(baselinePrompt, 'utf8'))).toBe(0);
    expect(createHash('sha256').update(BUILTIN_RAW_DEFAULT_PROMPT, 'utf8').digest('hex')).toBe(
      createHash('sha256').update(baselinePrompt, 'utf8').digest('hex'),
    );
    expect(BUILTIN_RAW_EMPTY_WORLD_PROMPT).toBe(
      '世界里还没有组织时，先告诉老板这个世界现在只有你；老板可以点「＋」选模板建组织，也可以直接告诉你想建什么，你用模板工具来建。',
    );
  });

  it('3. applies org + nodes + roles + links atomically with idempotency, conflict checks, deterministic IDs, and nullable plugin', () => {
    const empty = createEmptyWorld({
      protocolMajor: 1,
      commandId: 'cmd-apply-world',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    }, caller);
    const world = empty.result.world;
    const rows = new Map<string, OrganizationRow>();
    applyChangesToMap(rows, empty.changes.rows);
    const reader = memoryReader(world.worldId, rows);

    const applyParams: OrganizationApplyParams = {
      requestId: 'req-apply-1',
      steps: [
        { op: 'org', key: 'studio', displayName: '研发工作室' },
        {
          op: 'node',
          key: 'budget-only',
          org: { key: 'studio' },
          displayName: '预算单元',
          kind: 'unit',
          carriesBudget: true,
          carriesCredentials: false,
          responsibility: '统筹预算与核算范围',
          rules: '先对齐验收条件',
          executionScope: { key: 'budget-only' },
        },
        {
          op: 'node',
          key: 'cred-only',
          org: { key: 'studio' },
          displayName: '凭证单元',
          kind: 'unit',
          carriesBudget: false,
          carriesCredentials: true,
          executionScope: { key: 'cred-only' },
        },
        {
          op: 'role',
          key: 'exec',
          org: { key: 'studio' },
          displayName: '执行专员',
          executionScope: { key: 'budget-only' },
          responsibility: '执行交付',
          prompt: '负责落实交付。',
        },
        {
          op: 'role',
          key: 'lead',
          org: { key: 'studio' },
          displayName: '工作室统筹',
          executionScope: { key: 'budget-only' },
          responsibility: '统筹与拆解',
          prompt: '负责拆解与复核。',
          soul: '像资深搭档一样主动推进',
          defaultHelperRole: { key: 'exec' },
        },
        {
          op: 'role',
          key: 'reviewer',
          org: { key: 'studio' },
          displayName: '质量复核',
          executionScope: { key: 'cred-only' },
          responsibility: '复核产出',
          prompt: '负责复核产出。',
        },
        {
          op: 'link',
          org: { key: 'studio' },
          kind: 'link',
          from: { id: BUILTIN_RAW_ROLE_ID },
          to: { key: 'lead' },
          responsibility: '总管交办给统筹',
        },
        {
          op: 'link',
          org: { key: 'studio' },
          kind: 'link',
          from: { key: 'lead' },
          to: { key: 'reviewer' },
          responsibility: '提交复核',
        },
      ],
    };
    const first = applyOrganizationSteps(reader, applyParams, {
      plugin: { id: 'sample-plugin', version: '1.2.3' },
    });
    expect(validateApplyResult(first.result), JSON.stringify(validateApplyResult.errors)).toBe(true);
    expect(first.result.revision).toBeGreaterThan(0);
    expect(first.rows.length).toBeGreaterThan(0);

    const expectedOrgId = stableOrgEntityId(world.worldId, 'req-apply-1', 'studio');
    const expectedBudgetNodeId = stableOrgObjectId(world.worldId, expectedOrgId, 'node', 'budget-only');
    const expectedCredNodeId = stableOrgObjectId(world.worldId, expectedOrgId, 'node', 'cred-only');
    const expectedExecId = stableOrgObjectId(world.worldId, expectedOrgId, 'role', 'exec');
    const expectedLeadId = stableOrgObjectId(world.worldId, expectedOrgId, 'role', 'lead');

    expect(first.result.keys).toMatchObject({
      studio: expectedOrgId,
      'budget-only': expectedBudgetNodeId,
      'cred-only': expectedCredNodeId,
      exec: expectedExecId,
      lead: expectedLeadId,
    });

    // Commit to in-memory map
    applyChangesToMap(rows, first.rows);
    expect(hasActiveOrg(reader)).toBe(true);

    const orgRecord = readOrg(reader, expectedOrgId);
    expect(validateOrg(orgRecord), JSON.stringify(validateOrg.errors)).toBe(true);
    expect(orgRecord).toMatchObject({
      id: expectedOrgId,
      displayName: '研发工作室',
      plugin: { id: 'sample-plugin', version: '1.2.3' },
    });

    const leadObj = organizationObject(reader, { kind: 'role', id: expectedLeadId })!;
    expect(validateObj(leadObj)).toBe(true);
    expect(leadObj.orgId).toBe(expectedOrgId);
    expect(leadObj.settings?.soul).toBe('像资深搭档一样主动推进');
    expect(leadObj.settings?.defaultHelperRoleId).toBe(expectedExecId);
    expect(organizationRef({ kind: 'node', id: expectedBudgetNodeId }).domain).toBe('organization.node');

    // Persisted responsibility, default office roots on scope-carrying nodes, and single-place storage inside `organization`.
    const budgetNodeObj = organizationObject(reader, { kind: 'node', id: expectedBudgetNodeId })!;
    const credNodeObj = organizationObject(reader, { kind: 'node', id: expectedCredNodeId })!;
    expect(budgetNodeObj.values.responsibility).toBe('统筹预算与核算范围');
    expect(budgetNodeObj.values.roots).toEqual({
      preferredRoot: office,
      roots: [{ kind: 'folder', workspace: office }],
    });
    expect(credNodeObj.values.roots).toEqual({
      preferredRoot: office,
      roots: [{ kind: 'folder', workspace: office }],
    });
    const budgetNodeRow = rows.get(`organization.node\0${expectedBudgetNodeId}`)!.value;
    expect('carriesBudget' in budgetNodeRow).toBe(false);
    expect('carriesCredentials' in budgetNodeRow).toBe(false);
    expect('orgId' in budgetNodeRow).toBe(false);
    expect('kind' in budgetNodeRow).toBe(false);
    const orgRawRow = rows.get(`organization.org\0${expectedOrgId}`)!.value;
    expect('displayName' in orgRawRow).toBe(false);
    expect('archived' in orgRawRow).toBe(false);
    expect('revision' in orgRawRow).toBe(false);

    // Capabilities read directly from node flags; world root is always budget=true, credentials=false
    expect(readNodeScopeCapabilities(reader, expectedBudgetNodeId)).toEqual({
      nodeId: expectedBudgetNodeId,
      archived: false,
      orgId: expectedOrgId,
      kind: 'unit',
      carriesBudget: true,
      carriesCredentials: false,
      canCarryExecutionScope: true,
    });
    expect(readNodeScopeCapabilities(reader, expectedCredNodeId)).toEqual({
      nodeId: expectedCredNodeId,
      archived: false,
      orgId: expectedOrgId,
      kind: 'unit',
      carriesBudget: false,
      carriesCredentials: true,
      canCarryExecutionScope: true,
    });
    expect(scopeCarriesBudget(reader, { scope: 'world', worldId: world.worldId })).toBe(true);
    expect(scopeCarriesCredentials(reader, { scope: 'world', worldId: world.worldId })).toBe(false);
    expect(scopeCarriesExecution(reader, { scope: 'world', worldId: world.worldId })).toBe(true);
    expect(scopeCarriesBudget(reader, { scope: 'node', worldId: world.worldId, scopeId: expectedBudgetNodeId })).toBe(true);
    expect(scopeCarriesCredentials(reader, { scope: 'node', worldId: world.worldId, scopeId: expectedBudgetNodeId })).toBe(false);
    expect(scopeCarriesBudget(reader, { scope: 'node', worldId: world.worldId, scopeId: expectedCredNodeId })).toBe(false);
    expect(scopeCarriesCredentials(reader, { scope: 'node', worldId: world.worldId, scopeId: expectedCredNodeId })).toBe(true);

    // Idempotent replay
    const replay = applyOrganizationSteps(reader, applyParams, {
      plugin: { id: 'sample-plugin', version: '1.2.3' },
    });
    expect(replay.result).toEqual(first.result);
    expect(replay.rows).toEqual([]);

    // Same requestId with different params rejects WRITE_CONFLICT
    expect(() =>
      applyOrganizationSteps(reader, {
        requestId: 'req-apply-1',
        steps: [{ op: 'org', key: 'studio', displayName: '篡改名字' }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'WRITE_CONFLICT' }));

    // Re-applying identical steps with a new requestId in the SAME world produces distinct addresses for every entity.
    const sameStepsSecond = applyOrganizationSteps(reader, {
      requestId: 'req-apply-same-steps-2',
      steps: applyParams.steps,
    });
    expect(sameStepsSecond.rows.length).toBeGreaterThan(0);
    for (const [k, v] of Object.entries(first.result.keys)) {
      expect(sameStepsSecond.result.keys[k]).toBeDefined();
      expect(sameStepsSecond.result.keys[k]).not.toBe(v);
    }
    applyChangesToMap(rows, sameStepsSecond.rows);
    const sameStepsOrg = readOrg(reader, sameStepsSecond.result.keys.studio!);
    expect(validateOrg(sameStepsOrg), JSON.stringify(validateOrg.errors)).toBe(true);
    expect(sameStepsOrg?.plugin).toBeUndefined();
  });

  it('4. rolls back cleanly on invalid step without committing partial rows, and rejects inactive capability nodes', () => {
    const empty = createEmptyWorld({
      protocolMajor: 1,
      commandId: 'cmd-rollback',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    }, caller);
    const world = empty.result.world;
    const rows = new Map<string, OrganizationRow>();
    applyChangesToMap(rows, empty.changes.rows);
    const reader = memoryReader(world.worldId, rows);
    const baselineKeys = [...rows.keys()];

    expect(() =>
      applyOrganizationSteps(reader, {
        requestId: 'req-partial-fail',
        steps: [
          { op: 'org', key: 'o1', displayName: '回滚测试组织' },
          { op: 'node', key: 'n1', org: { key: 'o1' }, displayName: '单元', kind: 'unit', carriesBudget: true, carriesCredentials: false, executionScope: { key: 'n1' } },
          { op: 'role', key: 'r1', org: { key: 'o1' }, displayName: '岗一', executionScope: { key: 'n1' }, responsibility: '职责', prompt: '提示词', defaultHelperRole: { key: 'missing' } },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));

    // Nothing was mutated on rollback
    expect([...rows.keys()]).toEqual(baselineKeys);
    expect(hasActiveOrg(reader)).toBe(false);

    // Node carrying neither budget nor credentials cannot carry executionScope
    expect(() =>
      applyOrganizationSteps(reader, {
        requestId: 'req-no-cap-scope',
        steps: [
          { op: 'org', key: 'o2', displayName: '无边界组织' },
          { op: 'node', key: 'n-none', org: { key: 'o2' }, displayName: '无权单元', kind: 'unit', carriesBudget: false, carriesCredentials: false, executionScope: { key: 'n-none' } },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));

    // When bound to world executionScope, node with both flags false is valid and carries neither budget/credentials/execution
    const validPassive = applyOrganizationSteps(reader, {
      requestId: 'req-passive-node',
      steps: [
        { op: 'org', key: 'o2', displayName: '无边界组织' },
        { op: 'node', key: 'n-none', org: { key: 'o2' }, displayName: '纯结构单元', kind: 'department', carriesBudget: false, carriesCredentials: false, executionScope: 'world' },
      ],
    });
    applyChangesToMap(rows, validPassive.rows);
    const passiveNodeId = validPassive.result.keys['n-none']!;
    expect(scopeCarriesBudget(reader, { scope: 'node', worldId: world.worldId, scopeId: passiveNodeId })).toBe(false);
    expect(scopeCarriesCredentials(reader, { scope: 'node', worldId: world.worldId, scopeId: passiveNodeId })).toBe(false);
    expect(scopeCarriesExecution(reader, { scope: 'node', worldId: world.worldId, scopeId: passiveNodeId })).toBe(false);
    expect(organizationObject(reader, { kind: 'node', id: passiveNodeId })?.values.roots).toBeUndefined();
  });

  it('5. enforces built-in RAW invariants and validates stampCreatedMember capability/placement requirements', () => {
    const empty = createEmptyWorld({
      protocolMajor: 1,
      commandId: 'cmd-invariants',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    }, caller);
    const world = empty.result.world;
    const rows = new Map<string, OrganizationRow>();
    applyChangesToMap(rows, empty.changes.rows);
    const applied = applyOrganizationSteps(memoryReader(world.worldId, rows), {
      requestId: 'req-inv',
      steps: [
        { op: 'org', key: 'studio', displayName: '测试组织' },
        { op: 'node', key: 'unit', org: { key: 'studio' }, displayName: '主单元', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'unit' } },
        { op: 'node', key: 'dept', org: { key: 'studio' }, displayName: '纯部门', kind: 'department', carriesBudget: false, carriesCredentials: false, executionScope: 'world' },
        { op: 'role', key: 'helper', org: { key: 'studio' }, displayName: '协助岗', executionScope: { key: 'unit' }, responsibility: '协助', prompt: '协助完成任务' },
      ],
    });
    applyChangesToMap(rows, applied.rows);
    const reader = memoryReader(world.worldId, rows);
    const orgId = applied.result.keys.studio!;
    const unitId = applied.result.keys.unit!;
    const deptId = applied.result.keys.dept!;
    const helperId = applied.result.keys.helper!;

    // Built-in RAW invariants
    const rawObj = organizationObject(reader, { kind: 'role', id: BUILTIN_RAW_ROLE_ID })!;
    expect(isBuiltinRawSubject(rawObj.subject as OrganizationSubject)).toBe(true);
    const validRawEdit = {
      ...rawObj,
      version: 2,
      values: { ...rawObj.values, responsibility: '更新后的管家职责' },
      settings: { prompt: '老板修改后的提醒文字' },
      settingsVersion: 2,
    };
    expect(() => assertBuiltinRawIntact(validRawEdit, world.worldId)).not.toThrow();
    expect(() => assertBuiltinRawIntact({ ...validRawEdit, archived: true }, world.worldId)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.subject' }),
    );
    expect(() =>
      assertBuiltinRawIntact({ ...validRawEdit, values: { ...validRawEdit.values, displayName: 'Renamed' } }, world.worldId),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.displayName' }));
    expect(() =>
      assertBuiltinRawIntact(
        { ...validRawEdit, values: { ...validRawEdit.values, executionScope: { scope: 'node', worldId: world.worldId, scopeId: unitId } } },
        world.worldId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.executionScope' }));
    expect(() =>
      assertBuiltinRawIntact(
        { ...validRawEdit, values: { ...validRawEdit.values, permissionTags: ['owner-private'] } },
        world.worldId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.permissionTags' }));

    // stampCreatedMember validations (explicit capability flags required for node, reserved ids, blank name, placement checks)
    const createdRole = stampCreatedMember(reader, {
      kind: 'role',
      id: 'advisor',
      orgId,
      displayName: '顾问',
      executionScope: { scope: 'node', worldId: world.worldId, scopeId: unitId },
      defaultHelperRoleId: helperId,
    });
    expect(createdRole.organization.orgId).toBe(orgId);
    expect(createdRole.organization.settings?.defaultHelperRoleId).toBe(helperId);

    const createdNode = stampCreatedMember(reader, {
      kind: 'node',
      id: 'budget-node',
      displayName: '显式预算节点',
      carriesBudget: true,
      carriesCredentials: false,
      executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'budget-node' },
    });
    expect(createdNode.organization.carriesBudget).toBe(true);
    expect(createdNode.organization.carriesCredentials).toBe(false);

    expect(() =>
      stampCreatedMember(reader, {
        kind: 'node',
        id: 'missing-flags',
        displayName: '缺标记',
        executionScope: { scope: 'world', worldId: world.worldId },
      } as never),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.carriesBudget' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'node',
        id: 'missing-cred',
        displayName: '缺凭据标记',
        carriesBudget: true,
        executionScope: { scope: 'world', worldId: world.worldId },
      } as never),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.carriesCredentials' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'role',
        id: 'blank-name',
        displayName: '   ',
        executionScope: { scope: 'world', worldId: world.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.displayName' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'node',
        id: 'world',
        displayName: 'Reserved',
        carriesBudget: false,
        carriesCredentials: false,
        executionScope: { scope: 'world', worldId: world.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'role',
        id: BUILTIN_RAW_ROLE_ID,
        displayName: BUILTIN_RAW_DISPLAY_NAME,
        executionScope: { scope: 'world', worldId: world.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'node',
        id: 'self-dept',
        displayName: '纯部门节点',
        carriesBudget: false,
        carriesCredentials: false,
        executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'self-dept' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'role',
        id: 'bad-scope-role',
        displayName: '越权范围岗',
        executionScope: { scope: 'node', worldId: world.worldId, scopeId: deptId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));
  });
});
