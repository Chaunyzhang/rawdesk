import type { SessionToken } from '@rawdesk/contracts/work';

type Fields = Record<string, unknown>;
function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The HTTP option changes discovery only. Never use a header, an advertised
// tool name, or a caller-supplied "safe" flag as authority to run an operation.
export const collaborationName = 'tools_collaborate';
const localMethods = new Set([
  'organization.read', 'organization.apply', 'agents.list', 'agents.bindings',
  'conversation.send', 'conversation.read', 'conversation.deliveryStatus',
  'assignments.delegate', 'assignments.claim', 'assignments.deliver', 'assignments.returnForRework',
  'assignments.putTodo', 'assignments.read', 'assignments.list', 'wakeups.wait',
]);
export function isCollaborationMethod(method: string | undefined) {
  return method !== undefined && localMethods.has(method);
}

function localAddress(value: unknown, session: SessionToken) {
  if (!object(value)) return false;
  const { deviceId, instanceId, worldId } = session.role;
  return (!('deviceId' in value) || value.deviceId === deviceId) &&
    (!('instanceId' in value) || value.instanceId === instanceId) &&
    (!('ownerDeviceId' in value) || value.ownerDeviceId === deviceId) &&
    (!('worldId' in value) || value.worldId === worldId);
}

function isCreation(step: unknown) {
  if (!object(step)) return false;
  switch (step.op) {
    case 'org': return true;
    case 'node': return !step.carriesBudget && !step.carriesCredentials;
    case 'role': return step.executionScope === 'world' && !step.permissionTags && !step.upfrontTools &&
      !step.defaultHelperRole;
    default: return false;
  }
}

// Restrict the narrower transport *before* dispatch. All existing validators,
// session ownership checks, organization constraints and approval gates still run.
export function localCollaboration(command: Fields, session: SessionToken, preinstalledTool: boolean) {
  const { method, target, params } = command;
  if (typeof method !== 'string' || !object(params) || !localAddress(target, session)) return false;
  if (method === 'tools.call') return preinstalledTool;
  if (!localMethods.has(method) || !localAddress(params, session)) return false;
  // Peer wire variants reuse the same method names as the local schemas.
  if ('destination' in params || 'original' in params || 'source' in params || 'delivery' in params || 'message' in params) return false;
  if (params.workspace !== undefined && !localAddress(params.workspace, session)) return false;
  if (object(params.scope) && !localAddress(params.scope, session)) return false;
  for (const field of ['artifacts', 'attachments']) {
    const value = params[field];
    if (value !== undefined && (!Array.isArray(value) || value.length)) return false;
  }
  switch (method) {
    case 'organization.apply':
      return Array.isArray(params.steps) && params.steps.length > 0 && params.steps.every(isCreation);
    case 'assignments.putTodo':
      return params.status === 'accepted' && typeof params.todoId === 'string' && params.todoId.startsWith('accept:');
    case 'assignments.delegate':
      return !object(params.to) || localAddress(params.to, session);
    case 'conversation.send':
      return (!params.kind || params.kind === 'post') && ['mentions', 'recipients'].every(field => {
        const addresses = params[field];
        return addresses === undefined || (Array.isArray(addresses) && addresses.every(r => localAddress(r, session)));
      });
    case 'agents.list':
    case 'agents.bindings':
      return !params.view || params.view === 'agents';
    case 'wakeups.wait':
      return object(params.condition) && params.condition.kind === 'delivery';
    default: return true;
  }
}
