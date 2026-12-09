import type {
  ActivityEvent,
  CreateWorldRequest,
  ExecutionScope,
  InstanceAddress,
  MessageAuthor,
  WorldAddress,
  WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { ApplyStep, OrganizationApplyResult, PluginSource } from '@rawdesk/contracts/organization';
import { applyOrganizationSteps, stableOrgEntityId, stableOrgObjectId } from '../../src/org.js';
import type { OrganizationReader, OrganizationRow } from '../../src/relations.js';
import { createEmptyWorld, type WorldRowWrite } from '../../src/world.js';

export type CompanyLikeKeys = {
  orgKey?: string;
  orgDisplayName?: string;
  nodeKey?: string;
  nodeDisplayName?: string;
  nodeKind?: string;
  carriesBudget?: boolean;
  carriesCredentials?: boolean;
  rules?: string;
  includeRawLink?: boolean;
};

export function companyLikeApplySteps(options: CompanyLikeKeys = {}): [ApplyStep, ...ApplyStep[]] {
  const orgKey = options.orgKey ?? 'company';
  const orgDisplayName = options.orgDisplayName ?? '测试组织';
  const nodeKey = options.nodeKey ?? 'main';
  const nodeDisplayName = options.nodeDisplayName ?? '主单元';
  const nodeKind = options.nodeKind ?? 'unit';
  const carriesBudget = options.carriesBudget ?? true;
  const carriesCredentials = options.carriesCredentials ?? true;
  const orgRef = { key: orgKey };
  const nodeScope = carriesBudget || carriesCredentials ? { key: nodeKey } : ('world' as const);

  const steps: [ApplyStep, ...ApplyStep[]] = [
    { op: 'org', key: orgKey, displayName: orgDisplayName },
    {
      op: 'node',
      key: nodeKey,
      org: orgRef,
      displayName: nodeDisplayName,
      kind: nodeKind,
      carriesBudget,
      carriesCredentials,
      ...(options.rules !== undefined && { rules: options.rules }),
      executionScope: nodeScope,
    },
    {
      op: 'role',
      key: 'executor',
      org: orgRef,
      displayName: '执行专员',
      executionScope: nodeScope,
      responsibility: '承接并执行具体任务，按约定交付产物。',
      prompt: '你是组织里的执行专员，聚焦落实交办的具体事项并在完成后汇报结果。',
    },
    {
      op: 'role',
      key: 'coordinator',
      org: orgRef,
      displayName: '事项协调',
      executionScope: nodeScope,
      responsibility: '拆解事项、澄清要求并跟踪进展，协调执行岗位按期交付。',
      prompt: '你是组织里的事项协调岗位，负责梳理任务边界、分派工作并及时汇总结果。',
      defaultHelperRole: { key: 'executor' },
    },
    {
      op: 'role',
      key: 'lead',
      org: orgRef,
      displayName: '组织统筹',
      executionScope: nodeScope,
      responsibility: '统筹组织目标与关键事项进度，对接协调岗位与老板。',
      prompt: '你是组织里的统筹岗位，负责对齐目标、把控方向并协调事项推进。',
      defaultHelperRole: { key: 'executor' },
    },
    ...(options.includeRawLink
      ? [{
          op: 'link' as const,
          org: orgRef,
          kind: 'link',
          from: { id: 'raw' },
          to: { key: 'lead' },
          responsibility: '世界统筹协作衔接',
        }]
      : []),
    {
      op: 'link',
      org: orgRef,
      kind: 'link',
      from: { key: 'lead' },
      to: { key: 'coordinator' },
      responsibility: '明确目标、优先级并检查进展。',
    },
    {
      op: 'link',
      org: orgRef,
      kind: 'link',
      from: { key: 'coordinator' },
      to: { key: 'executor' },
      responsibility: '分派具体任务并验收结果。',
    },
  ];
  return steps;
}

export function companyLikeIds(worldId: string, applyRequestId: string, options: CompanyLikeKeys = {}) {
  const orgKey = options.orgKey ?? 'company';
  const nodeKey = options.nodeKey ?? 'main';
  const orgId = stableOrgEntityId(worldId, applyRequestId, orgKey);
  const nodeId = stableOrgObjectId(worldId, orgId, 'node', nodeKey);
  const leadId = stableOrgObjectId(worldId, orgId, 'role', 'lead');
  const coordinatorId = stableOrgObjectId(worldId, orgId, 'role', 'coordinator');
  const executorId = stableOrgObjectId(worldId, orgId, 'role', 'executor');
  return { orgId, nodeId, leadId, coordinatorId, executorId };
}

export function seedCompanyLikeWorld(options: {
  source: InstanceAddress;
  caller: { source: InstanceAddress; principal: MessageAuthor['kind']; subjectId: string; sourceGeneration: number };
  workspace: WorkspaceRef;
  commandId?: string;
  applyRequestId?: string;
  plugin?: PluginSource;
  keys?: CompanyLikeKeys;
}): {
  world: WorldAddress;
  rows: WorldRowWrite[];
  events: Omit<ActivityEvent, 'commitSequence'>[];
  applyResult: OrganizationApplyResult;
  ids: ReturnType<typeof companyLikeIds>;
  scope: ExecutionScope;
} {
  const commandId = options.commandId ?? 'create-world';
  const applyRequestId = options.applyRequestId ?? 'apply-company-like';
  const createCmd: CreateWorldRequest = {
    protocolMajor: 1,
    commandId,
    method: 'organization.create',
    target: options.source,
    params: { workspace: options.workspace },
  };
  const empty = createEmptyWorld(createCmd, options.caller);
  const world = empty.result.world;

  const rowMap = new Map<string, OrganizationRow>();
  for (const write of empty.changes.rows) {
    rowMap.set(`${write.ref.domain}\0${write.ref.id}`, {
      version: write.next.version,
      value: write.next.value,
    });
  }
  const reader: OrganizationReader = {
    world,
    readRow(ref) {
      return rowMap.get(`${ref.domain}\0${ref.id}`);
    },
  };

  const steps = companyLikeApplySteps(options.keys);
  const applied = applyOrganizationSteps(reader, { requestId: applyRequestId, steps }, {
    ...(options.plugin && { plugin: options.plugin }),
  });
  const ids = companyLikeIds(world.worldId, applyRequestId, options.keys);
  const carriesScope = (options.keys?.carriesBudget ?? true) || (options.keys?.carriesCredentials ?? true);
  const scope: ExecutionScope = carriesScope
    ? { scope: 'node', worldId: world.worldId, scopeId: ids.nodeId }
    : { scope: 'world', worldId: world.worldId };

  return {
    world,
    rows: [...empty.changes.rows, ...applied.rows],
    events: empty.changes.events,
    applyResult: applied.result,
    ids,
    scope,
  };
}
