import type * as Wire from '../generated/base/types.js';
import type { operations, OperationTypes } from '../generated/base/operations.js';
import type { CreateMemberParams } from '../generated/organization/types.js';

export type * from '../generated/base/types.js';
export { operations, schemaFile } from '../generated/base/operations.js';
export type { OperationTypes } from '../generated/base/operations.js';
export type { CommandEnvelope as WireCommandEnvelope } from '../generated/base/types.js';

export type BaseMethod = keyof OperationTypes;
export type MethodOfKind<Kind extends (typeof operations)[BaseMethod]['kind']> = {
  [M in BaseMethod]: (typeof operations)[M]['kind'] extends Kind ? M : never;
}[BaseMethod];

// Other groups can specialize the same wire header with their own catalog.
export type RequestEnvelope<Method extends string, Target extends Wire.TargetAddress, Params> =
  Omit<Wire.CommandEnvelope, 'method' | 'target' | 'params'> & {
    method: Method;
    target: Target;
    params: Params;
  };

export type CreateWorldRequest = RequestEnvelope<'organization.create',
  Wire.InstanceAddress & { worldId?: never }, Wire.CreateOrganizationParams>;
export type CreateMemberRequest = RequestEnvelope<'organization.create', Wire.WorldAddress, CreateMemberParams>
  & { expectedVersion: 0 };

export type CommandEnvelope<M extends BaseMethod = BaseMethod> = {
  [K in M]: K extends 'organization.create' ? CreateWorldRequest | CreateMemberRequest
    : RequestEnvelope<K, OperationTypes[K]['target'], OperationTypes[K]['params']>;
}[M];

export function isCreateWorldRequest(request: CommandEnvelope<'organization.create'>): request is CreateWorldRequest {
  return request.target.worldId === undefined;
}

export type ExecutionScope =
  | { scope: 'world'; worldId: string; scopeId?: never }
  | { scope: 'node'; worldId: string; scopeId: string };

// Read already validated wire fields in the world that owns the record.
// Missing scope, extra scopeId on world, or cross-world scopes are always rejected.
export function readExecutionScope(worldId: string, record: Partial<Wire.ExecutionScope>): ExecutionScope {
  if (worldId && record.worldId === worldId) {
    if (record.scope === 'world' && record.scopeId === undefined) return { scope: 'world', worldId };
    if (record.scope === 'node' && typeof record.scopeId === 'string' && record.scopeId.length > 0) {
      return { scope: 'node', worldId, scopeId: record.scopeId };
    }
  }
  throw new Error('Execution scope does not identify an owner in this world');
}

export type Receipt<Result extends Record<string, unknown> = Wire.CommittedReceipt['result']> =
  | (Omit<Wire.CommittedReceipt, 'result'> & { result: Result })
  | Wire.FailedReceipt;

// This mapping stays on the holding device. Messages and rounds carry WorkspaceRef.
export type RegisteredWorkspaceRoot = Pick<Wire.WorkspaceRef, 'ownerDeviceId' | 'rootId'> & {
  localPath: string;
};

export type EngineEndpointRegistration = Wire.InstanceAddress & Pick<Wire.RuntimeStatus, 'engineLaunchId'>;

// These bytes are part of the trusted owner's signed challenge.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function worldDatabase(worldId: string): string;
function worldDatabase(instanceRoot: string, worldId: string): string;
function worldDatabase(rootOrId: string, worldId?: string): string {
  const relative = `worlds/world-${encodeURIComponent(worldId ?? rootOrId)}/world.sqlite`;
  return worldId === undefined ? relative : rootOrId + '/' + relative;
}

export const macOSLayout = {
  instancesFromHome: 'Library/Application Support/RawDesk/instances',
  instanceRoot: (home: string, instanceId: string) =>
    `${home}/${macOSLayout.instancesFromHome}/${instanceId}`,
  worldDatabase,
  instanceFiles: {
    launcher: 'bin/rawdesk-launcher',
    current: 'current',
  },
  versionDirectory: (build: string, digest: string) => `versions/${build}-${digest}`,
  versionFiles: {
    desktop: 'RawDesk.app',
    binaries: 'bin',
    updater: 'bin/RawDeskUpdater',
    node: 'runtime/bin/node',
  },
  // Basenames in the instance's short socket directory. Discovery belongs to the supervisor.
  supervisorSocket: 's.sock',
  engineSocket: (launchId: string) => `e-${launchId}.sock`,
} as const;

// The caller supplies the resolved instance root digest and the OS user identity
// (UID or SID). Endpoint names have the same scope as the local registration.
function unixEndpoint(userId: string, rootDigest: string, service: string) {
  const name = service === 'supervisor' ? macOSLayout.supervisorSocket : macOSLayout.engineSocket(service);
  return '/tmp/rd-' + userId + '-' + rootDigest + '/' + name;
}

const windowsLayout = {
  instancesFromHome: 'AppData\\Local\\RawDesk\\instances',
  instanceRoot: (home: string, id: string, localAppData?: string) =>
    (localAppData || home + '\\AppData\\Local') + '\\RawDesk\\instances\\' + id,
  worldDatabase: (rootOrId: string, worldId?: string) => worldId === undefined
    ? worldDatabase(rootOrId).replaceAll('/', '\\')
    : rootOrId + '\\' + worldDatabase(worldId).replaceAll('/', '\\'),
  instanceFiles: { launcher: 'bin\\rawdesk-launcher.exe', current: 'current' },
  versionDirectory: (build: string, digest: string) => 'versions\\' + build + '-' + digest,
  versionFiles: { desktop: 'RawDesk.exe', binaries: 'bin', updater: 'bin\\RawDeskUpdater.exe', node: 'runtime\\node.exe' },
  serviceManager: 'windowsLogonTask',
  localEndpoint: (userSid: string, rootDigest: string, service: string) =>
    '\\\\.\\pipe\\rawdesk-' + userSid + '-' + rootDigest + '-' + (service === 'supervisor' ? 's' : 'e-' + service),
} as const;

const linuxLayout = {
  ...macOSLayout,
  instancesFromHome: '.local/share/rawdesk/instances',
  instanceRoot: (home: string, id: string, dataHome?: string) => (dataHome || home + '/.local/share') + '/rawdesk/instances/' + id,
  versionFiles: { desktop: 'rawdesk', binaries: 'bin', updater: 'bin/RawDeskUpdater', node: 'runtime/bin/node' },
  serviceManager: 'systemdUser', localEndpoint: unixEndpoint,
} as const;

const layouts = { darwin: { ...macOSLayout, serviceManager: 'launchd', localEndpoint: unixEndpoint },
  linux: linuxLayout, win32: windowsLayout } as const;

export function platformLayout(platform: NodeJS.Platform = process.platform) {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') return layouts[platform];
  throw new RangeError('Unsupported RawDesk platform: ' + platform);
}

export const macOSProgramIds = {
  desktop: 'com.rawdesk.desktop',
  updater: 'com.rawdesk.updater',
} as const;

// First installation supplies the fingerprint of its local self-signed code-signing certificate.
export function localCodeIdentities(certificateFingerprint: string) {
  return {
    desktop: { certificateFingerprint, identifier: macOSProgramIds.desktop },
    updater: { certificateFingerprint, identifier: macOSProgramIds.updater },
  };
}

const directLiteralWord = /[ \t]*(?:([\p{L}\p{N}_./:@%+,=^-]+)|'([^']*)'|"([^"\\$`!]*)")(?=[ \t]|$)/uy;
const directCliEnvToken = /[ \t]*(?:"\$RAWDESK_CLI"|\$RAWDESK_CLI)(?=[ \t]|$)/y;
const codexShellWrapper = /^\/bin\/(?:zsh|bash|sh)[ \t]+-lc[ \t]+(.+)$/s;

function decodePosixSingleQuotedWord(raw: string): string | undefined {
  if (/^'(?:[^']|'\\'')*'$/.test(raw)) return raw.slice(1, -1).replaceAll("'\\''", "'");
  const parsed = parseDirectLiteralCommand(raw);
  return parsed?.length === 1 ? parsed[0] : undefined;
}

// Only a single literal command without chaining, pipes or expansions is safe to inspect or auto-allow.
export function parseDirectLiteralCommand(command: string, allowRawdeskCliEnv = false): [string, ...string[]] | undefined {
  const source = command.replace(/[ \t]+$/, '');
  const words: string[] = [];
  let index = 0;
  if (allowRawdeskCliEnv) {
    directCliEnvToken.lastIndex = 0;
    const match = directCliEnvToken.exec(source);
    if (match) {
      words.push('$RAWDESK_CLI');
      index = directCliEnvToken.lastIndex;
    }
  }
  directLiteralWord.lastIndex = index;
  while (directLiteralWord.lastIndex < source.length) {
    const match = directLiteralWord.exec(source);
    if (!match) return undefined;
    words.push((match[1] ?? match[2] ?? match[3])!);
  }
  return words.length > 0 ? (words as [string, ...string[]]) : undefined;
}

export function isDirectRawdeskCommand(command: string, managedPath?: string): boolean {
  const words = parseDirectLiteralCommand(command, true);
  if (!words) return false;
  const executable = words[0];
  return executable === 'rawdesk' || executable === '$RAWDESK_CLI' || (!!managedPath && executable === managedPath);
}

export function isDirectRawdeskBash(tool: string, input: unknown, managedPath?: string): boolean {
  if (tool !== 'Bash' || !input || typeof input !== 'object' || Array.isArray(input)) return false;
  const command = (input as Record<string, unknown>).command;
  return typeof command === 'string' && isDirectRawdeskCommand(command, managedPath);
}

export function isDirectCodexRawdeskApproval(params: unknown, managedPath?: string): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  const record = params as Record<string, unknown>;
  if (record.kind !== undefined && record.kind !== 'command') return false;
  if (typeof record.command !== 'string') return false;
  let direct = isDirectRawdeskCommand(record.command, managedPath);
  if (!direct) {
    const wrapped = codexShellWrapper.exec(record.command.trim());
    const inner = wrapped?.[1] !== undefined ? decodePosixSingleQuotedWord(wrapped[1].trim()) : undefined;
    direct = typeof inner === 'string' && isDirectRawdeskCommand(inner, managedPath);
  }
  if (!direct) return false;
  const actions = record.commandActions;
  if (Array.isArray(actions) && actions.length > 0) {
    return actions.length === 1 && !!actions[0] && typeof actions[0] === 'object' &&
      typeof (actions[0] as Record<string, unknown>).command === 'string' &&
      isDirectRawdeskCommand((actions[0] as Record<string, unknown>).command as string, managedPath);
  }
  return true;
}
