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

export type CreateCompanyRequest = RequestEnvelope<'organization.create',
  Wire.InstanceAddress & { companyId?: never }, Wire.CreateOrganizationParams>;
export type CreateMemberRequest = RequestEnvelope<'organization.create', Wire.CompanyAddress, CreateMemberParams>
  & { expectedVersion: 0 };

export type CommandEnvelope<M extends BaseMethod = BaseMethod, View extends 'legacy' | 'wire' = 'legacy'> = {
  [K in M]: K extends 'organization.create' ? CreateCompanyRequest | CreateMemberRequest
    : RequestEnvelope<K, OperationTypes<View>[K]['target'], OperationTypes<View>[K]['params']>;
}[M];

export function isCreateCompanyRequest(request: CommandEnvelope<'organization.create'>): request is CreateCompanyRequest {
  return request.target.companyId === undefined && 'presetId' in request.params;
}

export type ExecutionScope =
  | { scope: 'company'; companyId: string; businessId?: never }
  | { scope: 'business'; companyId: string; businessId: string };

// Read already validated wire fields in the company that owns the record. A legacy
// business record borrows only its company ID from that address, never from its cwd.
export function readExecutionScope(companyId: string, record: Partial<Wire.ExecutionScope>): ExecutionScope {
  if (companyId && (record.scope === undefined ? record.companyId === undefined : record.companyId === companyId)) {
    if (record.scope === 'company' && record.businessId === undefined) return { scope: 'company', companyId };
    if ((record.scope === 'business' || record.scope === undefined) && record.businessId) {
      return { scope: 'business', companyId, businessId: record.businessId };
    }
  }
  throw new Error('Execution scope does not identify an owner in this company');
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

function companyDatabase(companyId: string): string;
function companyDatabase(instanceRoot: string, companyId: string): string;
function companyDatabase(rootOrId: string, companyId?: string): string {
  const relative = `companies/company-${encodeURIComponent(companyId ?? rootOrId)}/company.sqlite`;
  return companyId === undefined ? relative : rootOrId + '/' + relative;
}

export const macOSLayout = {
  instancesFromHome: 'Library/Application Support/RawDesk/instances',
  instanceRoot: (home: string, instanceId: string) =>
    `${home}/${macOSLayout.instancesFromHome}/${instanceId}`,
  companyDatabase,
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
  companyDatabase: (rootOrId: string, companyId?: string) => companyId === undefined
    ? companyDatabase(rootOrId).replaceAll('/', '\\')
    : rootOrId + '\\' + companyDatabase(companyId).replaceAll('/', '\\'),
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
