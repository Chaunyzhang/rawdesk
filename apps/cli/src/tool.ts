import { operations as devices } from '@rawdesk/contracts/devices/operations';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { operations as base, type CommandError, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { operations as accounting } from '@rawdesk/contracts/accounting/operations';
import { operations as round } from '@rawdesk/contracts/round/operations';
import { operations as owner } from '@rawdesk/contracts/owner/operations';
import { operations as work } from '@rawdesk/contracts/work/operations';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { operations as original } from '@rawdesk/contracts/original/operations';
import { operations as approval } from '@rawdesk/contracts/approval/operations';
import { operations as collaboration } from '@rawdesk/contracts/collaboration/operations';
import { operations as organization } from '@rawdesk/contracts/organization/operations';
import { operations as harness } from '@rawdesk/contracts/harness';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isWorkspaceTool, localFailure, readLocalIdentity, sandboxAccessDenied, targetDefaultKind,
  type LocalEndpoint } from '@rawdesk/device-transport/local';

export const catalog = { ...base, ...accounting, ...round, ...owner, ...work, ...intervention, ...original, ...approval,
  ...organization, ...collaboration,
  'devices.status': devices['devices.status'],
  'devices.capabilities': devices['devices.capabilities'],
  'devices.attachVm': devices['devices.attachVm'],
  'workspaces.list': devices['workspaces.list'],
  'workspaces.find': devices['workspaces.find'],
  'workspaces.read': devices['workspaces.read'],
  'workspaces.write': devices['workspaces.write'],
  'workspaces.diff': devices['workspaces.diff'],
  'workspaces.transfer': devices['workspaces.transfer'],
  'devices.cancelMail': devices['devices.cancelMail'],
  'artifacts.read': devices['artifacts.read'],
  'artifacts.register': devices['artifacts.register'],
  'artifacts.upload': devices['artifacts.upload'],
  'assignments.read': devices['assignments.read'],
  'agents.accountSettings': harness['agents.accountSettings'],
  'agents.configureAccounts': harness['agents.configureAccounts'],
  'agents.login': harness['agents.login'],
  'occupancy.selectAgent': harness['occupancy.selectAgent'],
  'agents.rescan': harness['agents.rescan'],
  'agents.list': harness['agents.list'],
  'agents.bindings': harness['agents.bindings'],
  'occupancy.registerAccount': harness['occupancy.registerAccount'],
  'actions.reconcile': harness['actions.reconcile'],
    'occupancy.capacity': harness['occupancy.capacity'],
    'occupancy.capabilities': harness['occupancy.capabilities'],
    'occupancy.stopSubagent': harness['occupancy.stopSubagent'],
    'occupancy.start': harness['occupancy.start'],
    'occupancy.close': harness['occupancy.close'],
    'occupancy.replace': harness['occupancy.replace'],
    'occupancy.reset': harness['occupancy.reset'],
    'occupancy.recoveryStatus': harness['occupancy.recoveryStatus'], };

export type ConnectSessionCli = (instanceId: string, secret: string) => Promise<{
  instance: InstanceAddress;
  call(command: WireCommandEnvelope): Promise<unknown>;
}>;

export function cliInstanceAddress(endpoint: LocalEndpoint, commandId?: string) {
  try { return readLocalIdentity(endpoint).instance; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw localFailure('HOST_OFFLINE', commandId);
    throw error;
  }
}

export function managedToolEnvironment(environment: NodeJS.ProcessEnv, path: string | undefined, platform = process.platform) {
  const env = { ...environment };
  for (const name of Object.keys(env)) {
    if (name === 'PATH' || (platform === 'win32' && name.toUpperCase() === 'PATH')) delete env[name];
  }
  if (path !== undefined) env.PATH = path;
  return env;
}

function jsonObject(text: string | undefined, field: string, id: string) {
  if (text !== undefined) {
    try {
      const value = JSON.parse(text);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* Report the option name without echoing its contents. */ }
  }
  const { error } = localFailure('INVALID_ARGUMENT', id);
  throw { error: { ...error, location: '/' + field } };
}

export function sessionTarget(command: WireCommandEnvelope, role: string | undefined) {
  if (isWorkspaceTool(command.method)) {
    const { deviceId, instanceId, worldId } = jsonObject(role, 'RAWDESK_ROLE', command.commandId);
    if (typeof deviceId !== 'string' || typeof instanceId !== 'string' || typeof worldId !== 'string')
      throw localFailure('INSTANCE_MISMATCH', command.commandId);
    return { deviceId, instanceId, worldId };
  }
  if (!['organization.read', 'occupancy.capacity', 'devices.status', 'devices.capabilities', 'tools.list', 'tools.call'].includes(command.method) || command.target.worldId !== undefined) return command.target;
  const seat = jsonObject(role, 'RAWDESK_ROLE', command.commandId);
  if (seat.deviceId !== command.target.deviceId || seat.instanceId !== command.target.instanceId ||
      typeof seat.worldId !== 'string' || typeof seat.deviceId !== 'string' || typeof seat.instanceId !== 'string')
    throw localFailure('INSTANCE_MISMATCH', command.commandId);
  return { deviceId: seat.deviceId, instanceId: seat.instanceId, worldId: seat.worldId };
}

export function sessionExecutionMode(endpoint: LocalEndpoint) {
  let text: string;
  try { text = readFileSync(join(endpoint.instanceRoot, 'instance-config.json'), 'utf8'); }
  catch (reason) {
    if ((reason as NodeJS.ErrnoException).code === 'ENOENT') return 'world';
    throw reason;
  }
  const config = jsonObject(text, 'instance-config.json', '');
  const instance = cliInstanceAddress(endpoint);
  if (config.address?.deviceId !== instance.deviceId || config.address?.instanceId !== instance.instanceId ||
      (config.mode !== 'executor' && config.mode !== 'world')) throw localFailure('INSTANCE_MISMATCH');
  return config.mode as 'executor' | 'world';
}

const validCommandError = baseValidator('#/definitions/CommandError');

export function commandIdArg(argv: readonly string[]) {
  try {
    const id = parseArgs({ args: [...argv], allowPositionals: true, strict: false,
      options: { 'command-id': { type: 'string' } } }).values['command-id'];
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

export function toolExitCode(result: unknown) {
  if (result !== null && typeof result === 'object' && 'status' in result) {
    const status = (result as { status?: unknown }).status;
    if (status === 'failed' || status === 'needsReconciliation') return 1;
  }
  return 0;
}

export function presentToolError(reason: unknown, commandId?: string): { error: CommandError; hint?: string } {
  if (reason !== null && typeof reason === 'object' && 'error' in reason &&
      validCommandError((reason as { error?: unknown }).error)) {
    const { error, hint } = reason as { error: CommandError; hint?: unknown };
    return { error, ...(typeof hint === 'string' && { hint }) };
  }
  const denied = sandboxAccessDenied(reason, commandId);
  if (denied) return denied;
  const code = (reason as { code?: unknown })?.code;
  const parseError = reason instanceof SyntaxError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_'));
  return localFailure(parseError ? 'INVALID_ARGUMENT' : 'EFFECT_UNKNOWN', commandId);
}

function defaultCliTarget(method: string, opTarget: unknown, role: string, id: string): WireCommandEnvelope['target'] | undefined {
  const kind = method === 'tools.call' ? 'tools.call' : targetDefaultKind(method, opTarget);
  if (!kind) return undefined;
  const seat = jsonObject(role, 'RAWDESK_ROLE', id);
  if (typeof seat.deviceId !== 'string' || typeof seat.instanceId !== 'string') throw localFailure('INSTANCE_MISMATCH', id);
  if (kind === 'instance') return { deviceId: seat.deviceId, instanceId: seat.instanceId };
  if (kind === 'tools.call') {
    return typeof seat.worldId === 'string'
      ? { deviceId: seat.deviceId, instanceId: seat.instanceId, worldId: seat.worldId }
      : { deviceId: seat.deviceId, instanceId: seat.instanceId };
  }
  if (typeof seat.worldId !== 'string') throw localFailure('INSTANCE_MISMATCH', id);
  if (kind === 'world') return { deviceId: seat.deviceId, instanceId: seat.instanceId, worldId: seat.worldId };
  if (typeof seat.roleId !== 'string') throw localFailure('INSTANCE_MISMATCH', id);
  return { deviceId: seat.deviceId, instanceId: seat.instanceId, worldId: seat.worldId, roleId: seat.roleId };
}

// The session transport authenticates the destination before presenting the environment token.
export async function runToolCli(connect: ConnectSessionCli, argv = process.argv.slice(2), env = process.env,
  executor = false) {
  let values: { instance?: string; target?: string; params?: string; 'command-id'?: string; 'expected-version'?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      instance: { type: 'string' }, target: { type: 'string' }, params: { type: 'string' },
      'command-id': { type: 'string' }, 'expected-version': { type: 'string' },
    } }));
  } catch (reason) {
    throw presentToolError(reason, commandIdArg(argv) ?? randomUUID());
  }
  const id = values['command-id'] ?? randomUUID();
  const discovery = positionals[0] === 'tools' && ['search', 'describe'].includes(positionals[1] ?? '');
  if (discovery && (positionals.length !== 3 || !positionals[2]?.trim() || values.params || values.target))
    throw localFailure('INVALID_ARGUMENT', id);
  const method = discovery ? 'tools.list' : Object.entries(catalog).find(([, entry]) => entry.cli?.length === positionals.length &&
    entry.cli.every((part, index) => part === positionals[index]))?.[0];
  if (!method) throw localFailure('INVALID_ARGUMENT', id);
  const op = catalog[method as keyof typeof catalog];
  if (!(op.callers as readonly string[]).includes('role')) throw localFailure('ACCESS_DENIED', id);
  const secret = env.RAWDESK_SESSION_TOKEN;
  if (!secret) throw localFailure('ACCESS_DENIED', id);
  const envInstanceId = env.RAWDESK_INSTANCE_ID;
  const envInstance = env.RAWDESK_INSTANCE;
  if (envInstanceId !== undefined && envInstance !== undefined && envInstanceId !== envInstance) {
    throw localFailure('INSTANCE_MISMATCH', id);
  }
  const defaultedInstance = envInstanceId ?? envInstance;
  if (values.instance !== undefined && defaultedInstance !== undefined && values.instance !== defaultedInstance) {
    throw localFailure('INSTANCE_MISMATCH', id);
  }
  const instance = values.instance ?? defaultedInstance;
  if (!instance) throw localFailure('INSTANCE_MISMATCH', id);
  const defaulted = values.target === undefined && env.RAWDESK_ROLE !== undefined
    ? defaultCliTarget(method, 'target' in op ? op.target : undefined, env.RAWDESK_ROLE, id)
    : undefined;
  const target = defaulted ?? jsonObject(values.target, 'target', id);
  const params = jsonObject(values.params ?? '{}', 'params', id);
  const localTarget = !executor && !isWorkspaceTool(method);
  if (localTarget && instance !== target.instanceId) throw localFailure('INSTANCE_MISMATCH', id);
  const expected = values['expected-version'];
  const client = await connect(instance, secret);
  if (client.instance.instanceId !== instance ||
      (localTarget && target.deviceId !== client.instance.deviceId)) {
    throw localFailure('INSTANCE_MISMATCH', id);
  }
  process.stderr.write(`RawDesk · ${instance}\n`);
  const response = await client.call({ protocolMajor: 1, method, commandId: id, target, params,
    ...(expected !== undefined && { expectedVersion: Number(expected) }) });
  const result = method === 'tools.list' && !params.pluginId
    ? (await import('./discovery.js')).discover(response, positionals[1]!, positionals[2], id)
    : response;
  process.stdout.write(JSON.stringify(result) + '\n');
  return result;
}
