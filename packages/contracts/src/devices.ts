import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { ValidateFunction } from 'ajv';
import { canonicalJson, type CompanyAddress, type ErrorCode, type InstanceAddress } from './base.js';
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

export function sameCompany(a: CompanyAddress, b: CompanyAddress) {
  return sameInstance(a, b) && a.companyId === b.companyId;
}

// registered comes from the current local trust record. presented.fingerprint
// comes from the TLS peer key, independently of the discovery address and hello.
const validIdentity = getValidator('#/definitions/PeerIdentity');

export function checkPeerIdentity(registered: PeerIdentity, presented: PeerIdentity, company: CompanyAddress): ErrorCode | undefined {
  if (!validIdentity(presented)) return 'PEER_IDENTITY_MISMATCH';
  if (!sameInstance(registered.address, presented.address) || registered.fingerprint !== presented.fingerprint ||
      registered.mode !== presented.mode) return 'PEER_IDENTITY_MISMATCH';
  if (registered.mode === 'company') {
    if (!sameInstance(company, presented.address) || registered.companyId !== company.companyId ||
        presented.companyId !== company.companyId) return 'PEER_IDENTITY_MISMATCH';
  } else if (!registered.allowedCompanies?.some(address => sameCompany(address, company)) ||
             !presented.allowedCompanies?.some(address => sameCompany(address, company))) return 'PEER_IDENTITY_MISMATCH';
}

// Both signers use the existing company operation digest encoding. Only the
// unsigned semantic params are hashed; the verifier selects the local issuer.
type UnsignedTrustChange = {
  target: CompanyAddress | InstanceAddress; expectedVersion: number;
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
  source: CompanyAddress;
  target: CompanyAddress;
  sourceGeneration: number;
  connectionGeneration: number;
}

type CommandOrigin = Pick<PeerMailRecord, 'source' | 'sourceGeneration' | 'commandId'>;

function originParts({ source, sourceGeneration, commandId }: CommandOrigin) {
  return [source.deviceId, source.instanceId, source.companyId, sourceGeneration, commandId];
}

export function peerCommandKey(mail: CommandOrigin): string {
  return JSON.stringify(originParts(mail));
}

export function peerOutboxKey(mail: CommandOrigin & Pick<PeerMailRecord, 'target'>): string {
  const { target } = mail;
  return JSON.stringify([...originParts(mail), target.deviceId, target.instanceId, target.companyId]);
}

export function peerParamsDigest(content: PeerMailContent<'wire'>): string {
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

const validMail = getValidator('#/definitions/PeerMailEnvelope');

export function checkInboundPeerMail(link: AuthenticatedMailLink, input: unknown): ErrorCode | undefined {
  if (unsupportedProtocol(input)) return 'PROTOCOL_UNSUPPORTED';
  if (!validMail(input)) return 'INVALID_ARGUMENT';
  const { connectionGeneration, mail, content } = input as PeerMailEnvelope<'wire'>;
  if (!sameCompany(mail.source, link.source) || !sameCompany(mail.target, link.target) ||
      !sameCompany(content.message.sender, link.source)) return 'PEER_IDENTITY_MISMATCH';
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
  if (!sameCompany(mail.source, link.source) || !sameCompany(mail.target, link.target) ||
      !sameCompany(mail.source, original.source) || !sameCompany(mail.target, original.target)) return 'PEER_IDENTITY_MISMATCH';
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
