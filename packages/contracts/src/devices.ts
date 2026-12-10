import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { ValidateFunction } from 'ajv';
import { canonicalJson, type WorldAddress, type ErrorCode, type InstanceAddress } from './base.js';
import type { DeviceChallengeRequest } from './owner.js';
import type { OpenPortPreviewParams, PeerIdentity, PeerMailAcknowledgement, PeerMailContent, PeerMailEnvelope,
  PeerMailRecord, PortPreviewReceipt, TrustSubject, WorkspaceTransferReceipt } from '../generated/devices/types.js';
import { getValidator } from '../generated/devices/validate.js';
import type { OperationTypes } from './device-operations.js';

export type * from '../generated/devices/types.js';
export { operations, schemaFile, type OperationTypes } from './device-operations.js';

export function sameInstance(a: InstanceAddress, b: InstanceAddress) {
  return a.deviceId === b.deviceId && a.instanceId === b.instanceId;
}

export function sameWorld(a: WorldAddress, b: WorldAddress) {
  return sameInstance(a, b) && a.worldId === b.worldId;
}

// registered comes from the current local trust record. presented.fingerprint
// comes from the TLS peer key, independently of the discovery address and hello.
const validIdentity = getValidator('#/definitions/PeerIdentity');

export function checkPeerIdentity(registered: PeerIdentity, presented: PeerIdentity, world: WorldAddress): ErrorCode | undefined {
  if (!validIdentity(presented)) return 'PEER_IDENTITY_MISMATCH';
  if (!sameInstance(registered.address, presented.address) || registered.fingerprint !== presented.fingerprint ||
      registered.mode !== presented.mode) return 'PEER_IDENTITY_MISMATCH';
  if (registered.mode === 'world') {
    if (!sameInstance(world, presented.address) || registered.worldId !== world.worldId ||
        presented.worldId !== world.worldId) return 'PEER_IDENTITY_MISMATCH';
  } else if (!registered.allowedWorlds?.some(address => sameWorld(address, world)) ||
             !presented.allowedWorlds?.some(address => sameWorld(address, world))) return 'PEER_IDENTITY_MISMATCH';
}

// Both signers use the existing world operation digest encoding. Only the
// unsigned semantic params are hashed; the verifier selects the local issuer.
type UnsignedTrustChange = {
  target: WorldAddress | InstanceAddress; expectedVersion: number;
} & ({ method: 'devices.pair'; params: { subject: TrustSubject; pairingId: string } }
  | { method: 'devices.unpair'; params: { subject: TrustSubject } });

export function trustChallengeRequest(command: UnsignedTrustChange): DeviceChallengeRequest {
  const { method, target, expectedVersion } = command;
  const { subject } = command.params;
  const params = method === 'devices.pair' ? { subject, pairingId: command.params.pairingId } : { subject };
  const { deviceId, instanceId } = subject.peer.address;
  return { operation: method, targetId: 'devices.trust:' + JSON.stringify([deviceId, instanceId]),
    targetVersion: expectedVersion, operationDigest: createHash('sha256')
      .update(canonicalJson({ method, target, params, expectedVersion })).digest('hex') };
}

// Issued by the authenticated transport for one directed stream. It is never
// reconstructed from the untrusted envelope or from the local SQLite row.
export interface AuthenticatedMailLink {
  source: WorldAddress;
  target: WorldAddress;
  sourceGeneration: number;
  connectionGeneration: number;
}

type CommandOrigin = Pick<PeerMailRecord, 'source' | 'sourceGeneration' | 'commandId'>;

function originParts({ source, sourceGeneration, commandId }: CommandOrigin) {
  return [source.deviceId, source.instanceId, source.worldId, sourceGeneration, commandId];
}

export function peerCommandKey(mail: CommandOrigin): string {
  return JSON.stringify(originParts(mail));
}

export function peerOutboxKey(mail: CommandOrigin & Pick<PeerMailRecord, 'target'>): string {
  const { target } = mail;
  return JSON.stringify([...originParts(mail), target.deviceId, target.instanceId, target.worldId]);
}

export function peerParamsDigest(content: PeerMailContent): string {
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

const validMail = getValidator('#/definitions/PeerMailEnvelope');

export function checkInboundPeerMail(link: AuthenticatedMailLink, input: unknown): ErrorCode | undefined {
  if (unsupportedProtocol(input)) return 'PROTOCOL_UNSUPPORTED';
  if (!validMail(input)) return 'INVALID_ARGUMENT';
  const { connectionGeneration, mail, content } = input as PeerMailEnvelope;
  if (!sameWorld(mail.source, link.source) || !sameWorld(mail.target, link.target) ||
      !sameWorld(content.message.sender, link.source)) return 'PEER_IDENTITY_MISMATCH';
  if (mail.sourceGeneration !== link.sourceGeneration || connectionGeneration !== link.connectionGeneration) return 'WRITE_CONFLICT';
  if (mail.commandId !== content.message.commandId || mail.sourceCommitSequence !== content.message.commitSequence ||
      peerParamsDigest(content) !== mail.paramsDigest) return 'INVALID_ARGUMENT';
}

const validAck = getValidator('#/definitions/PeerMailAcknowledgement');

function unsupportedProtocol(input: unknown) {
  return typeof input === 'object' && input !== null && 'protocolMajor' in input && input.protocolMajor !== 1;
}

// For an ack the authenticated peer is the target of the original mail. Check
// the original persisted occurrence, including its digest, before advancing it.
export function checkPeerAcknowledgement(link: AuthenticatedMailLink, original: PeerMailRecord, input: unknown): ErrorCode | undefined {
  if (unsupportedProtocol(input)) return 'PROTOCOL_UNSUPPORTED';
  if (!validAck(input)) return 'INVALID_ARGUMENT';
  const { mail, connectionGeneration, gaps, confirmedThrough } = input as PeerMailAcknowledgement;
  if (!sameWorld(mail.source, link.source) || !sameWorld(mail.target, link.target) ||
      !sameWorld(mail.source, original.source) || !sameWorld(mail.target, original.target)) return 'PEER_IDENTITY_MISMATCH';
  if (mail.sourceGeneration !== link.sourceGeneration || connectionGeneration !== link.connectionGeneration ||
      peerCommandKey(mail) !== peerCommandKey(original) || mail.sourceSequence !== original.sourceSequence ||
      mail.paramsDigest !== original.paramsDigest || mail.sourceCommitSequence !== original.sourceCommitSequence ||
      (original.targetCommitSequence !== undefined && original.targetCommitSequence !== mail.targetCommitSequence)) return 'WRITE_CONFLICT';
  if (mail.sourceSequence > confirmedThrough && !gaps.length) return 'INVALID_ARGUMENT';
  const [firstGap] = gaps;
  if (firstGap && firstGap.first !== confirmedThrough + 1) return 'INVALID_ARGUMENT';
  let previousEnd: number | undefined;
  for (const gap of gaps) {
    if (gap.first > gap.last || (previousEnd !== undefined && gap.first <= previousEnd + 1) ||
        (gap.first <= mail.sourceSequence && mail.sourceSequence <= gap.last)) return 'INVALID_ARGUMENT';
    previousEnd = gap.last;
  }
}

type WorkspaceMethod = Extract<keyof OperationTypes, `workspaces.${string}`>;
type WorkspaceRequest = {
  [M in WorkspaceMethod]: Pick<OperationTypes[M], 'target' | 'params'> & { method: M };
}[WorkspaceMethod];

const validDeviceCommand = getValidator();

// The authenticated holder is independent of the caller's target and paths.
// A transfer is handled by the source. The receiver checks the destination
// against its own registration before making its copy available.
export function checkWorkspaceCommand(holder: InstanceAddress, input: unknown): ErrorCode | undefined {
  if (unsupportedProtocol(input)) return 'PROTOCOL_UNSUPPORTED';
  if (!validDeviceCommand(input)) return 'INVALID_ARGUMENT';
  const request = input as WorkspaceRequest;
  const matches = (location: { holder: InstanceAddress }) => sameInstance(holder, location.holder);
  let valid: boolean;
  switch (request.method) {
    case 'workspaces.list':
    case 'workspaces.gitGraph':
      valid = matches(request.params);
      break;
    case 'workspaces.find':
      valid = matches(request.params.under);
      break;
    case 'workspaces.read':
      valid = matches(request.params.location ?? request.params.revision!.location);
      break;
    case 'workspaces.write': {
      const { location, base } = request.params;
      valid = matches(location) && (!base || matches(base.location));
      break;
    }
    case 'workspaces.diff': {
      const comparison = request.params;
      valid = 'repository' in comparison ? matches(comparison.repository)
        : matches(comparison.before.location) && matches(comparison.after.location);
      break;
    }
    case 'workspaces.transfer': {
      const { source, files } = request.params;
      valid = matches(source.location) && files.every(file => matches(file.location));
      break;
    }
    default: return 'INVALID_ARGUMENT';
  }
  if (!valid || !sameInstance(holder, request.target)) return 'PEER_IDENTITY_MISMATCH';
}

const validTransfer = getValidator('#/definitions/WorkspaceTransferReceipt') as ValidateFunction<WorkspaceTransferReceipt>;
export function checkWorkspaceTransferReceipt(request: Pick<OperationTypes['workspaces.transfer'], 'params'> & { commandId: string },
  input: unknown): ErrorCode | undefined {
  if (!validTransfer(input)) return 'INVALID_ARGUMENT';
  const { source, destination } = request.params;
  if (!sameInstance(source.location.holder, input.source.location.holder) || !sameInstance(destination.holder, input.destination.holder) ||
      (input.received && !sameInstance(destination.holder, input.received.location.holder))) return 'PEER_IDENTITY_MISMATCH';
  if (request.commandId !== input.commandId || !equal(source, input.source) || !equal(destination, input.destination) ||
      (input.received && (!equal(destination, input.received.location) || source.commit !== input.received.commit))) return 'WRITE_CONFLICT';
  for (const { asset, readableAs } of input.chunks) {
    if (!sameInstance(asset.version.holder, source.location.holder) ||
        (readableAs && !sameInstance(readableAs.version.holder, destination.holder))) return 'PEER_IDENTITY_MISMATCH';
    if (readableAs && (!equal(asset.scope, readableAs.scope) || asset.version.digest !== readableAs.version.digest)) return 'WRITE_CONFLICT';
  }
}

const validPreview = getValidator('#/definitions/PortPreviewReceipt') as ValidateFunction<PortPreviewReceipt>;
export function checkPortPreviewReceipt(holder: InstanceAddress, binding: OpenPortPreviewParams, input: unknown): ErrorCode | undefined {
  if (!validPreview(input)) return 'INVALID_ARGUMENT';
  if (!sameInstance(holder, input.holder)) return 'PEER_IDENTITY_MISMATCH';
  if (!equal(input.binding, binding)) return 'WRITE_CONFLICT';
}

const inlineImageFormats: Record<string, (head: Uint8Array) => boolean> = {
  'image/png': head => head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a,
  'image/jpeg': head => head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff,
  'image/gif': head => head.length >= 6 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 &&
    head[3] === 0x38 && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61,
  'image/webp': head => head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
    head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50,
};

export function isInlineImageType(mediaType: string): boolean {
  return Object.hasOwn(inlineImageFormats, mediaType);
}

export function inlineImageMatchesHeader(mediaType: string, head: Uint8Array): boolean {
  return inlineImageFormats[mediaType]?.(head) === true;
}
