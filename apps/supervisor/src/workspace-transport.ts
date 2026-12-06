import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { canonicalJson, type CommandError, type ErrorCode, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ChunkTransferRef, PeerHello } from '@rawdesk/contracts/devices';
import type { ChunkManifest, WorkspaceRevision } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';

export const routeOperations = {
  'workspaces.routeRead': { kind: 'query', version: 1 },
  'workspaces.routeWrite': { kind: 'command', version: 1 },
  'workspaces.copyOpen': { kind: 'command', version: 1 },
  'workspaces.copyBlock': { kind: 'chunk', version: 1 },
  'workspaces.copyStatus': { kind: 'query', version: 1 },
  'workspaces.copyFinish': { kind: 'command', version: 1 },
  'workspaces.copyApply': { kind: 'command', version: 1 },
} as const;

// A v1 or newer workspace read handler understands revisions in listing and graph results.
export function workspaceReadForPeer<T extends { revision?: WorkspaceRevision }>(result: T, hello?: PeerHello) {
  if (!hello || (hello.commandVersions?.['workspaces.routeRead'] ?? 0) >= routeOperations['workspaces.routeRead'].version) return result;
  const { revision, ...legacy } = result;
  return legacy;
}

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const hash = (value: unknown) => digest(canonicalJson(value));
export const fault = (code: ErrorCode, id: string): never => { throw localFailure(code, id); };

export function errorCode(error: unknown) {
  const reason = error as { code?: string; error?: { code: ErrorCode } } | undefined;
  return reason?.error?.code ?? reason?.code;
}

export function problem(error: unknown, id?: string) {
  const code = errorCode(error);
  if (code && ['ACCESS_DENIED', 'INVALID_ARGUMENT', 'WRITE_CONFLICT', 'HOST_OFFLINE', 'NOT_FOUND', 'EXTERNAL_UNAVAILABLE',
    'PEER_IDENTITY_MISMATCH', 'INSTANCE_MISMATCH', 'PROTOCOL_UNSUPPORTED', 'EFFECT_UNKNOWN'].includes(code)) {
    const wrapped = (error as { error?: CommandError }).error;
    if (wrapped) {
      const correlationId = typeof id === 'string' && id ? id : wrapped.correlationId;
      return { error: { ...wrapped, correlationId: correlationId || localFailure(code as ErrorCode).error.correlationId } };
    }
    return localFailure(code as ErrorCode, id);
  }
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return localFailure('WRITE_CONFLICT', id);
  if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') return localFailure('ACCESS_DENIED', id);
  return localFailure('EXTERNAL_UNAVAILABLE', id);
}

export function linkCompany(source: PeerHello['source'], target: PeerHello['target']) {
  const scope = source.mode === 'company' ? source : target;
  if (!scope.companyId) throw localFailure('PEER_IDENTITY_MISMATCH');
  return scope.companyId;
}

export async function manifest(file: string, occurrence: string, part: number, source: InstanceAddress, companyId: string): Promise<ChunkManifest> {
  const fd = await open(file, 'r');
  try {
    const stream = fd.createReadStream({ highWaterMark: 256 * 1024, autoClose: false });
    const whole = createHash('sha256'), chunks = [];
    let byteLength = 0;
    for await (const bytes of stream) {
      whole.update(bytes);
      chunks.push({ offset: byteLength, length: bytes.length, digest: digest(bytes) });
      byteLength += bytes.length;
    }
    const uploadId = hash([source, occurrence, part]);
    return { uploadId, byteLength, chunks, asset: { scope: { scope: 'company', companyId },
      version: { holder: source, artifactId: uploadId, version: 1, digest: whole.digest('hex') } } };
  } finally { await fd.close(); }
}

export function reference({ uploadId, asset, byteLength }: ChunkManifest): ChunkTransferRef {
  return { uploadId, asset, byteLength };
}

export function packedWire(target: InstanceAddress, commandId: string, method: keyof typeof routeOperations,
  params: Record<string, unknown>): WireCommandEnvelope {
  return { protocolMajor: 1, commandId, target, method, params };
}
