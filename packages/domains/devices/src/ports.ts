import type { CompanyAddress, InstanceAddress, RequestEnvelope } from '@rawdesk/contracts/base';
import type {
  AuthenticatedMailLink, ChunkProgress, ChunkTransferRef, ChunkWriteHeader, CompanyPairParams, CompanyUnpairParams,
  DeviceCapabilities, DevicePairParams, DeviceSnapshot, DeviceUnpairParams, PeerMailAcknowledgement, PeerMailEnvelope,
  PeerMailRecord, StatusParams,
} from '@rawdesk/contracts/devices';
import type { ChallengeRequest, DeviceChallengeRequest, DeviceOwnerChallenge, LocalOwnerControl,
  OwnerChallenge, OwnerChangeReceipt } from '@rawdesk/contracts/owner';
import type { ChunkManifest } from '@rawdesk/contracts/work';

// The company engine consumes a company challenge in its writer transaction.
// The executor's supervisor consumes a device challenge and changes its trust
// record in the same persistent update, even when its service company is offline.
type TrustChange<Address extends InstanceAddress, Pair, Unpair> = (
  RequestEnvelope<'devices.pair', Address, Pair> | RequestEnvelope<'devices.unpair', Address, Unpair>
) & { expectedVersion: number };

export interface CompanyTrustPort {
  issue(target: CompanyAddress, control: LocalOwnerControl, request: ChallengeRequest): Promise<OwnerChallenge>;
  consume(control: LocalOwnerControl, command: TrustChange<CompanyAddress, CompanyPairParams, CompanyUnpairParams>): Promise<OwnerChangeReceipt>;
}

export interface DeviceTrustPort {
  issue(target: InstanceAddress & { companyId?: never }, control: LocalOwnerControl, request: DeviceChallengeRequest): Promise<DeviceOwnerChallenge>;
  consume(control: LocalOwnerControl, command: TrustChange<InstanceAddress & { companyId?: never }, DevicePairParams, DeviceUnpairParams>): Promise<OwnerChangeReceipt>;
}

export interface DeviceStatusPort {
  status(target: CompanyAddress | InstanceAddress, params: StatusParams): Promise<DeviceSnapshot>;
  capabilities(target: CompanyAddress | InstanceAddress, params: StatusParams): Promise<DeviceCapabilities>;
}

export interface PeerMailboxPort {
  // Return the original command's receipt only after the receiving company commits.
  receive(link: AuthenticatedMailLink, envelope: PeerMailEnvelope<'wire'>): Promise<PeerMailAcknowledgement>;
  // The original source is now local. Only the authenticated target can acknowledge.
  acknowledge(link: AuthenticatedMailLink, ack: PeerMailAcknowledgement): Promise<void>;
}

// Migration 013 projects these rows. Use peerCommandKey(mail) as the row ID
// and as the qualified receiver-side receipt reference. Wire commandId stays
// unchanged. Outgoing content is committed in the existing outbox transaction.
export interface PeerMailRows {
  'devices.peerOutbox': PeerMailRecord;
  'devices.peerInbox': PeerMailRecord & { targetCommitSequence: number };
}

// The holder binds this port to the current authenticated peer. open/status
// revalidate the grant and manifest. A write resolves after durable verification,
// so awaiting it supplies backpressure independently of the control channel.
export interface ChunkTransferPort {
  open(manifest: ChunkManifest): Promise<ChunkProgress>;
  status(transfer: ChunkTransferRef): Promise<ChunkProgress>;
  write(header: ChunkWriteHeader, bytes: Uint8Array): Promise<ChunkProgress>;
  finish(transfer: ChunkTransferRef): Promise<ChunkProgress>;
  cancel(transfer: ChunkTransferRef): Promise<ChunkProgress>;
}
