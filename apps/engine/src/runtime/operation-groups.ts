import { setImmediate as yieldTurn } from 'node:timers/promises';
import { accountingVariants } from '@rawdesk/command-runtime/pricing-ports';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { operations as approvalOps } from '@rawdesk/contracts/approval/operations';
import { getValidator as approvalValidator } from '@rawdesk/contracts/approval/validate';
import { operations as originalOps } from '@rawdesk/contracts/original/operations';
import { getValidator as originalValidator } from '@rawdesk/contracts/original/validate';
import { operations as allOwnerOps } from '@rawdesk/contracts/owner/operations';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import { operations as allRoundOps } from '@rawdesk/contracts/round/operations';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import type { EngineOperationGroup } from '../server.js';
import { operations as devices } from '@rawdesk/contracts/devices/operations';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import { collaborationVariants } from '@rawdesk/command-runtime/collaboration-ports';
import { operations as accounting } from '@rawdesk/contracts/accounting/operations';
import { getValidator as priceValidator } from '@rawdesk/contracts/accounting/validate';
import { operations as base } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { operations as collaboration } from '@rawdesk/contracts/collaboration/operations';
import { getValidator as collaborationValidator } from '@rawdesk/contracts/collaboration/validate';
import { operations as organization } from '@rawdesk/contracts/organization/operations';
import { getValidator as organizationValidator } from '@rawdesk/contracts/organization/validate';
import { operations as harness } from '@rawdesk/contracts/harness';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { getValidator as interventionValidator } from '@rawdesk/contracts/intervention/validate';
import { operations as work } from '@rawdesk/contracts/work/operations';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';

// The collaboration branches include both the original inputs and the new variants.
const { 'conversation.send': _send, ...baseMethods } = base;
const { 'occupancy.interruptStatus': _status, 'conversation.deliveryStatus': _deliveryStatus, ...interventionMethods } = intervention;
export { accountingVariants };
export { getValidator as accountingValidator } from '@rawdesk/contracts/accounting/validate';
const { 'artifacts.read': _assetRead, 'artifacts.register': _assetRegister, 'assignments.deliver': _deliver, 'assignments.dispatch': _dispatch, 'assignments.read': _read, 'occupancy.close': _close, 'organization.spawnWorker': _spawn, ...workMethods } = work;
const { 'conversation.send': _variantSend, 'assignments.deliver': _variantDeliver, ...variants } = collaborationVariants;
export const publicGroups = [
  { operations: {
    'devices.status': devices['devices.status'],
    'devices.capabilities': devices['devices.capabilities'],
    'devices.attachVm': devices['devices.attachVm'],
    'devices.cancelMail': devices['devices.cancelMail'],
    'artifacts.read': devices['artifacts.read'],
    'artifacts.register': devices['artifacts.register'],
    'artifacts.upload': devices['artifacts.upload'],
    'conversation.send': devices['conversation.send'],
    'conversation.deliveryStatus': devices['conversation.deliveryStatus'],
    'assignments.dispatch': devices['assignments.dispatch'],
    'assignments.deliver': devices['assignments.deliver'],
    'assignments.read': devices['assignments.read'],
    'devices.pair': devices['devices.pair'],
    'devices.unpair': devices['devices.unpair'],
    'workspaces.list': devices['workspaces.list'],
    'workspaces.find': devices['workspaces.find'],
    'workspaces.read': devices['workspaces.read'],
    'workspaces.write': devices['workspaces.write'],
    'workspaces.diff': devices['workspaces.diff'],
    'workspaces.transfer': devices['workspaces.transfer'],
    'workspaces.gitGraph': devices['workspaces.gitGraph'],
    'organization.spawnWorker': devices['organization.spawnWorker'],
    'occupancy.start': devices['occupancy.start'],
    'occupancy.replace': devices['occupancy.replace']
  }, getValidator: devicesValidator },
  { operations: accounting, getValidator: priceValidator },
  { operations: baseMethods, getValidator: baseValidator },
  { operations: interventionMethods, getValidator: interventionValidator },
  { operations: workMethods, getValidator: workValidator },
  { operations: organization, getValidator: organizationValidator },
  { operations: { ...collaboration, ...variants }, getValidator: collaborationValidator },
  { operations: {
    'occupancy.capacity': harness['occupancy.capacity'],
    'occupancy.capabilities': harness['occupancy.capabilities'],
    'occupancy.stopSubagent': harness['occupancy.stopSubagent'],
    'occupancy.close': harness['occupancy.close'],
    'occupancy.reset': harness['occupancy.reset'],
    'occupancy.recoveryStatus': harness['occupancy.recoveryStatus'],
    'occupancy.interruptStatus': harness['occupancy.interruptStatus'],
    'agents.accountSettings': harness['agents.accountSettings'],
    'agents.configureAccounts': harness['agents.configureAccounts'],
    'agents.login': harness['agents.login'],
    'occupancy.selectAgent': harness['occupancy.selectAgent'],
    'agents.rescan': harness['agents.rescan'],
    'agents.list': harness['agents.list'],
    'agents.bindings': harness['agents.bindings'],
    'occupancy.registerAccount': harness['occupancy.registerAccount'],
    'actions.reconcile': harness['actions.reconcile'],
  }, getValidator: harnessValidator },
];

const { 'budget.read': _roundBudget, ...roundOps } = allRoundOps;
const { 'budget.setLimit': _ownerBudget, 'privacy.setGrant': _ownerGrant, ...ownerOps } = allOwnerOps;

export function engineOperationGroups(writer: EngineOperationGroup, cli: EngineOperationGroup): EngineOperationGroup[] {
  return [
    writer, { operations: originalOps, validate: originalValidator() }, { operations: approvalOps, validate: approvalValidator() },
    ...publicGroups.map(({ operations, getValidator }) => ({ operations, validate: getValidator() })), cli,
    { operations: accountingVariants, validate: priceValidator() }, { operations: roundOps, validate: roundValidator() },
    { operations: ownerOps, validate: ownerValidator() },
    { operations: { 'privacy.setGrant': devices['privacy.setGrant'] }, validate: devicesValidator() },
  ];
}

type Operation = { kind: 'command' | 'query' | 'subscription'; validate: EngineOperationGroup['validate'] };

export function validateEngineRequest(kind: string, request: WireCommandEnvelope, operation: Operation | undefined,
  id: string): asserts operation is Operation {
  if (kind === 'command' && operation?.kind === kind && request.method === 'budget.setLimit' && request.params && !Object.hasOwn(request.params, 'proof') && !Object.hasOwn(request.params, 'desktop'))
    throw localFailure('ACCESS_DENIED', id);
  if (kind === 'command' && operation?.kind === kind) requireClaimVersion(request, id);
  if (!operation || operation.kind !== kind || !operation.validate(request)) {
    const failure = localFailure('INVALID_ARGUMENT', id);
    if (request.method === 'owner.applySettings' && Array.isArray(request.params?.changes)) {
      const index = request.params.changes.findIndex(item => !ownerValidator('#/definitions/SettingsChange')(item));
      if (index >= 0) failure.error.location = 'params.changes[' + index + ']';
    }
    throw failure;
  }
  if (request.params.worldId !== undefined && request.params.worldId !== request.target.worldId &&
      ['conversation.send', 'assignments.dispatch', 'budget.read', 'inbox.list'].includes(request.method)) {
    throw localFailure('INVALID_ARGUMENT', id);
  }
}

export function requireClaimVersion(request: WireCommandEnvelope, id: string) {
  if (request.method === 'assignments.claim' && request.expectedVersion === undefined)
    throw { error: { code: 'WRITE_CONFLICT', location: 'expectedVersion', retry: 'reconcileFirst', correlationId: id } };
}

export async function warmWorldPage(catalog: ReadonlyMap<string, Operation>) {
  const methods = ['organization.read', 'organization.listWorkers', 'inbox.list', 'conversation.read', 'occupancy.status'];
  const validators = new Set(methods.map(method => catalog.get(method)?.validate));
  for (const validate of validators) {
    if (!validate || !('schemaEnv' in validate)) continue;
    await yieldTurn();
    try { void validate.schemaEnv; }
    catch { /* Surface a validation error through the query that uses this schema. */ }
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const DEFAULT_MCP_ACTIVITY_EXCLUDE_KINDS = [
  'budget.usage',
  'budget.reserved',
  'budget.released',
  'conversations.roundDelivery',
] as const;

const MCP_DEFAULT_ACTIVITY_LIMIT = 20;
const MCP_DEFAULT_ACTIVITY_MAX_BYTES = 16000;

// Shared defaults and hints for scoped session tool invocations (MCP and scoped CLI).
export function mcpToolCommand(wire: WireCommandEnvelope): WireCommandEnvelope {
  if (!object(wire)) return wire;
  if (wire.method === 'conversation.readRounds' && object(wire.params) && wire.params.maxBytes === undefined)
    return { ...wire, params: { ...wire.params, maxBytes: 16000 } };
  if (wire.method === 'activity.query' && object(wire.params)) {
    const params = wire.params;
    const includeRoleSnapshots = params.includeRoleSnapshots !== undefined
      ? params.includeRoleSnapshots
      : Array.isArray(params.kinds) && params.kinds.includes('activity.roleSnapshot');
    return {
      ...wire,
      params: {
        ...params,
        limit: params.limit === undefined ? MCP_DEFAULT_ACTIVITY_LIMIT : params.limit,
        maxBytes: params.maxBytes === undefined ? MCP_DEFAULT_ACTIVITY_MAX_BYTES : params.maxBytes,
        includeRoleSnapshots,
        ...(params.excludeKinds === undefined && params.kinds === undefined && {
          excludeKinds: [...DEFAULT_MCP_ACTIVITY_EXCLUDE_KINDS],
        }),
      },
    };
  }
  return wire;
}

export function mcpToolResult(wire: WireCommandEnvelope, result: unknown) {
  if (object(wire) && wire.method === 'organization.update' && object(result) && object(result.error) &&
      result.error.code === 'INVALID_ARGUMENT' && result.error.location === 'params.changes.office' &&
      object(wire.params) && object(wire.params.subject) && wire.params.subject.kind === 'node')
    return { ...result, hint: '给节点设工作目录请用 changes.roots，填写 preferredRoot 和 roots 列表。' };
  return result;
}
