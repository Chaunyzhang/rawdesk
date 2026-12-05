import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { ValidateFunction } from 'ajv';
import { canonicalJson, type CompanyAddress, type ErrorCode, type InstanceAddress } from './base.js';
import { sameCompany, sameInstance } from './devices.js';
import { checkOpenRound, type InputBatch } from './harness.js';
import type * as Harness from '../generated/harness/types.js';
import type { FrameHeader, RemoteLaunchPermit, RemoteRoundRef } from '../generated/round/types.js';
import type { SessionToken } from '../generated/work/types.js';
import type { RemoteArchiveACK, RemoteStream, RemoteStreamSegment, TreeOwnership } from '../generated/tree/types.js';
import { getValidator as harness } from '../generated/harness/validate.js';
import { getValidator as tree } from '../generated/tree/validate.js';

export type { RemoteLaunchPermit, RemoteRoundRef, RemoteArchiveACK, RemoteStream, RemoteStreamSegment, TreeOwnership };
export type { RemoteSessionRPC, RemoteSessionRPCLookup, RemoteSessionRPCReply, RemoteRPCOutcome } from '../generated/harness/types.js';
export type RemoteOpenRound = Omit<Harness.RemoteOpenRound<'wire'>, 'inputs'> & { inputs: InputBatch };

// Supplied by the paired transport after checking the executor's grant to this
// company. A reconnect changes the link, never the original round or tree.
export interface AuthenticatedExecutionLink {
  company: CompanyAddress;
  execution: InstanceAddress;
  engineLaunchId: string;
  connectionGeneration: number;
  commandVersions?: Readonly<Record<string, number>>;
}

const validOpen = harness('#/definitions/RemoteOpenRound') as ValidateFunction<RemoteOpenRound>;
const validRpc = harness('#/definitions/RemoteSessionRpc') as ValidateFunction<Harness.RemoteSessionRPC>;
const validLookup = harness('#/definitions/RemoteSessionRpcLookup') as ValidateFunction<Harness.RemoteSessionRPCLookup>;
const validReply = harness('#/definitions/RemoteSessionRpcReply') as ValidateFunction<Harness.RemoteSessionRPCReply>;
const validOwnership = tree('#/definitions/TreeOwnership') as ValidateFunction<TreeOwnership>;
const validSegment = tree('#/definitions/RemoteStreamSegment') as ValidateFunction<RemoteStreamSegment>;
const validAck = tree('#/definitions/RemoteArchiveAck') as ValidateFunction<RemoteArchiveACK>;

type PlacedParams = Harness.PlacedSpawnWorkerParams | Harness.PlacedStartOccupancyParams | Harness.PlacedReplaceOccupancyParams;

// The command has passed the placement schema. Registration belongs to the
// selected account on the running instance, independently of the role's host.
export function checkExecutionPlacement(execution: InstanceAddress, account: Harness.RegisteredAccount, params: PlacedParams): ErrorCode | undefined {
  if (!sameInstance(params, execution) || !sameInstance(account.registration.execution, execution) ||
      (params.workspace && params.workspace.ownerDeviceId !== execution.deviceId)) return 'PEER_IDENTITY_MISMATCH';
  if (params.selection && (params.selection.accountRef !== account.accountRef ||
      (params.selection.driverId !== undefined && params.selection.driverId !== account.registration.driverId))) return 'INVALID_ARGUMENT';
}

function invalidFrame(input: unknown): ErrorCode {
  const packet = input && typeof input === 'object' && 'launch' in input ? input.launch : input;
  const header = packet && typeof packet === 'object' && 'header' in packet ? packet.header : undefined;
  if (typeof header === 'object' && header !== null && 'protocolMajor' in header && header.protocolMajor !== 1)
    return 'PROTOCOL_UNSUPPORTED';
  return 'INVALID_ARGUMENT';
}

function checkRoute(link: AuthenticatedExecutionLink, header: FrameHeader, fromCompany: boolean, kind: string): ErrorCode | undefined {
  const { company, execution } = link;
  if (!sameInstance(header.sender, fromCompany ? company : execution) ||
      !sameInstance(header.receiver, fromCompany ? execution : company)) return 'PEER_IDENTITY_MISMATCH';
  if (header.engineLaunchId !== link.engineLaunchId || header.connectionGeneration !== link.connectionGeneration) return 'WRITE_CONFLICT';
  if ((link.commandVersions?.[kind] ?? 0) < 1) return 'PROTOCOL_UNSUPPORTED';
}

export function checkTreeOwnership(company: CompanyAddress, execution: InstanceAddress, registeredTree: RemoteRoundRef['tree'],
  input: unknown): ErrorCode | undefined {
  if (!validOwnership(input)) return 'INVALID_ARGUMENT';
  if (!sameCompany(input.company, company) || !sameInstance(input.execution, execution) ||
      (input.route === 'local') !== sameInstance(company, execution)) return 'PEER_IDENTITY_MISMATCH';
  if (!equal(input.tree, registeredTree)) return 'WRITE_CONFLICT';
}

// On first receipt the paired host supplies the permit. On replay the executor
// also binds the frame to its original durable launch registration.
export function checkRemoteOpenRound(link: AuthenticatedExecutionLink, issued: RemoteLaunchPermit<'wire'> | undefined,
  input: unknown): ErrorCode | undefined {
  if (!validOpen(input)) return invalidFrame(input);
  const { launch, inputs } = input;
  const { header, permit, tree, workspace, parameterDigest } = launch;
  const error = checkRoute(link, header, true, input.kind);
  if (error) return error;
  if (!sameCompany(permit.binding.round.role, link.company) || !sameInstance(permit.binding.execution, link.execution) ||
      workspace.ownerDeviceId !== link.execution.deviceId) return 'PEER_IDENTITY_MISMATCH';
  if (issued && !equal(header, issued.header)) return 'WRITE_CONFLICT';
  const expected = issued ?? launch;
  return checkOpenRound({ local: link.execution, peer: link.company, engineLaunchId: link.engineLaunchId,
    connectionGeneration: link.connectionGeneration },
    { kind: 'driver.openRoundV2', header, permit, tree, workspace, parameterDigest, inputs },
    { kind: 'driver.openRoundV2', originalRequestId: expected.header.requestId, permit: expected.permit,
      tree: expected.tree, workspace: expected.workspace, parameterDigest: expected.parameterDigest, inputs });
}

function checkOrigin(link: AuthenticatedExecutionLink, expected: RemoteRoundRef, actual: RemoteRoundRef): ErrorCode | undefined {
  if (!sameCompany(actual.round.role, link.company) || !sameInstance(actual.execution, link.execution)) return 'PEER_IDENTITY_MISMATCH';
  if (!equal(actual, expected)) return 'WRITE_CONFLICT';
}

type AuthenticateSession = (digest: string, peer: InstanceAddress) => SessionToken<'wire'> | undefined;

export function checkRemoteSessionRpc(link: AuthenticatedExecutionLink, registered: RemoteRoundRef, input: unknown,
  authenticate?: AuthenticateSession): ErrorCode | undefined {
  if (!validRpc(input)) return invalidFrame(input);
  const error = checkRoute(link, input.header, false, input.kind) ?? checkOrigin(link, registered, input.origin);
  if (error) return error;
  const originalId = input.command?.commandId ?? `${input.origin.tree.launchId}:${input.sequence}`;
  if (originalId !== input.originalRequestId) return 'INVALID_ARGUMENT';
  const payload = input.command ? canonicalJson(input.command) : Buffer.from(input.bytesBase64!, 'base64');
  if (createHash('sha256').update(payload).digest('hex') !== input.parameterDigest) return 'INVALID_ARGUMENT';
  if (input.via === 'cli') {
    const session = authenticate?.(input.tokenDigest!, link.execution);
    const { round, tree } = registered;
    if (!session || session.revoked || session.tokenDigest !== input.tokenDigest || !sameInstance(session.execution, link.execution) ||
        !equal(session.role, round.role) || session.occupancyGeneration !== round.occupancyGeneration ||
        session.sessionId !== round.sessionId || !equal(session.tree, tree)) return 'ACCESS_DENIED';
  }
}

type RpcReceiptIdentity = Pick<Harness.RemoteSessionRPC, 'origin' | 'originalRequestId' | 'parameterDigest'>;

// The host reads by original occurrence and ID before comparing the digest.
// A miss on the digest alone cannot prove that the host never received a call.
export function checkRemoteRpcLookup(link: AuthenticatedExecutionLink, registered: RemoteRoundRef, input: unknown,
  original?: RpcReceiptIdentity): ErrorCode | undefined {
  if (!validLookup(input)) return invalidFrame(input);
  const error = checkRoute(link, input.header, false, input.kind) ?? checkOrigin(link, registered, input.origin);
  if (error) return error;
  if (original && (!equal(original.origin, input.origin) || original.originalRequestId !== input.originalRequestId ||
      original.parameterDigest !== input.parameterDigest)) return 'WRITE_CONFLICT';
}

export function checkRemoteRpcReply(link: AuthenticatedExecutionLink, sent: Harness.RemoteSessionRPC | Harness.RemoteSessionRPCLookup,
  input: unknown): ErrorCode | undefined {
  if (!validReply(input)) return invalidFrame(input);
  const { header, outcome } = input;
  const error = checkRoute(link, header, true, sent.kind) ?? checkOrigin(link, sent.origin, outcome.origin);
  if (error) return error;
  if (outcome.state === 'notReceived' && sent.kind !== 'execution.rpcLookup') return 'INVALID_ARGUMENT';
  if (header.requestId !== sent.header.requestId || header.connectionGeneration !== sent.header.connectionGeneration ||
      header.engineLaunchId !== sent.header.engineLaunchId || outcome.originalRequestId !== sent.originalRequestId ||
      outcome.parameterDigest !== sent.parameterDigest) return 'WRITE_CONFLICT';
}

export type RemoteStreamRef = { origin: RemoteRoundRef; stream: RemoteStream };

export function checkRemoteSegment(link: AuthenticatedExecutionLink, expected: RemoteStreamRef,
  segment: unknown, payload: Uint8Array): ErrorCode | undefined {
  if (!validSegment(segment)) return invalidFrame(segment);
  const error = checkRoute(link, segment.header, false, segment.kind) ?? checkOrigin(link, expected.origin, segment.origin);
  if (error) return error;
  if (segment.stream !== expected.stream) return 'WRITE_CONFLICT';
  if (segment.first > segment.last || payload.byteLength !== segment.byteLength ||
      createHash('sha256').update(payload).digest('hex') !== segment.digest) return 'INVALID_ARGUMENT';
}

// localThrough is the spool's minimum durable prefix across its existing
// readers for this stream. An unseen reader starts at zero.
export function remoteReclaimThrough(link: AuthenticatedExecutionLink,
  expected: RemoteStreamRef & { producedThrough: number; localThrough: number; previousHostThrough: number }, ack: unknown
): { through: number } | { error: ErrorCode } {
  if (!validAck(ack)) return { error: invalidFrame(ack) };
  const error = checkRoute(link, ack.header, true, ack.kind) ?? checkOrigin(link, expected.origin, ack.origin);
  if (error) return { error };
  if (ack.stream !== expected.stream) return { error: 'WRITE_CONFLICT' };
  const { producedThrough, localThrough, previousHostThrough } = expected;
  if (!Number.isSafeInteger(producedThrough) || !Number.isSafeInteger(localThrough) || localThrough < 0 ||
      !Number.isSafeInteger(previousHostThrough) || previousHostThrough < 0 || previousHostThrough > producedThrough ||
      localThrough > producedThrough || ack.contiguousThrough > producedThrough) return { error: 'INVALID_ARGUMENT' };
  if (ack.contiguousThrough < previousHostThrough) return { error: 'WRITE_CONFLICT' };
  if (ack.gaps.length && ack.gaps[0]!.first !== ack.contiguousThrough + 1) return { error: 'INVALID_ARGUMENT' };
  let previousEnd: number | undefined;
  for (const gap of ack.gaps) {
    if (gap.last < gap.first || gap.last > producedThrough || (previousEnd !== undefined && gap.first <= previousEnd + 1))
      return { error: 'INVALID_ARGUMENT' };
    previousEnd = gap.last;
  }
  return { through: Math.min(localThrough, ack.contiguousThrough) };
}
