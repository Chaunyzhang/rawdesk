import { isDeepStrictEqual as equal } from 'node:util';
import { archiveBinding, registerSegment, type ArchivedSegment } from '@rawdesk/artifact-store/raw-segments';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { RemoteStreamSegment, RemoteArchiveACK } from '@rawdesk/contracts/tree';
import { localFailure } from '@rawdesk/device-transport/local';
import { authenticated, launchRef, type Launch, type PeerRoute } from './peer-placement.js';
import { put } from './wake.js';

export function archiveRemote(tx: WriteTransaction, peer: PeerRoute, segment: RemoteStreamSegment, archived?: ArchivedSegment) {
  const { origin, stream, first, last, byteLength, digest, header } = segment;
  const { round, execution, tree } = origin;
  const launch = tx.readRow(launchRef(round.attemptId))?.value as Launch | undefined;
  if (!launch || !authenticated(tx, execution, peer) || !equal(launch.tree, tree) || !equal(launch.permit.binding.round, round) ||
      !equal(launch.permit.binding.execution, execution) || !equal(header.sender, execution) || !equal(header.receiver, launch.header.sender) ||
      header.connectionGeneration !== peer.connectionGeneration || header.engineLaunchId !== peer.engineLaunchId ||
      !tx.readRow({ domain: 'budget.permitUse', id: launch.permit.permitId })) throw localFailure('ACCESS_DENIED');
  const binding = archiveBinding(launch.permit.binding, tree);
  if (!archived) return binding;
  if (archived.first !== first || archived.last !== last || archived.stream !== stream || !equal(archived.tree, tree) ||
      archived.attemptId !== round.attemptId) throw localFailure('WRITE_CONFLICT');
  const key = [round.attemptId, execution.deviceId, execution.instanceId, tree.launchId, tree.treeId, tree.treeGeneration, stream];
  const ref = { domain: 'artifacts.remoteSegment', id: JSON.stringify([...key, first]) };
  const record = { origin, stream, first, last, byteLength, digest, file: archived.file };
  const prior = tx.readRow(ref);
  if (prior && !equal(prior.value, record)) throw localFailure('WRITE_CONFLICT');
  const position = registerSegment(tx, archived);
  const cursor = { domain: 'artifacts.remoteArchive', id: JSON.stringify(key) };
  if (!prior) {
    put(tx, ref, record);
    put(tx, cursor, { origin, stream, contiguousThrough: position.contiguousThrough, gaps: position.gaps, commitSequence: tx.commitSequence });
  }
  return { kind: 'execution.archiveAck', origin, stream, header: { ...header, sender: header.receiver, receiver: header.sender },
    contiguousThrough: position.contiguousThrough, gaps: position.gaps,
    commitSequence: Number(tx.readRow(cursor)!.value.commitSequence) } satisfies RemoteArchiveACK;
}
