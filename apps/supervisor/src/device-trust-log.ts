import { closeSync, constants, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { TrustSubject } from '@rawdesk/contracts/devices';
import type { DeviceOwnerChallenge, OwnerAudit, OwnerDecision } from '@rawdesk/contracts/owner';
import { recordAudit } from '@rawdesk/diagnostics/audit';
import { fault } from '@rawdesk/diagnostics/log';

type AuditEntry = { kind: 'denied'; audit: OwnerAudit };
type ConnectionEntry = { kind: 'connection'; peer: InstanceAddress; connectionGeneration: number };
export type AppliedEntry = { commandId: string; controlId: string; digest: string } & (
  { kind: 'challenge'; challenge: DeviceOwnerChallenge } |
  { kind: 'decision'; decision: OwnerDecision; subject: TrustSubject; paired: boolean; audit: OwnerAudit }
);
type TrustEntry = AuditEntry | ConnectionEntry | AppliedEntry;
export const peerKey = ({ deviceId, instanceId }: InstanceAddress) => JSON.stringify([deviceId, instanceId]);

// The launcher holds the instance's exclusive supervisor lock. One flushed
// record commits the consumed challenge, trust change, receipt and audit. If a
// process stops mid-write, only the unterminated tail is discarded on startup.
export function deviceTrustLog(root: string, instance: InstanceAddress, options?: { testSkipSync?: boolean }) {
  const skipSync = Boolean(options?.testSkipSync);
  const fd = openSync(join(root, 'device-trust.jsonl'), constants.O_RDWR | constants.O_CREAT, 0o600);
  const requests = new Map<string, { entry: AppliedEntry; sequence: number }>();
  const challenges = new Map<string, DeviceOwnerChallenge>();
  const peers = new Map<string, { subject: TrustSubject; version: number; paired: boolean; decisionId: string }>();
  let sequence = 0;
  let offset = 0;
  let closed = false;
  function close() { if (!closed) { closed = true; closeSync(fd); } }
  function requireOpen() { if (closed) throw new Error('Device trust log closed'); }
  function index(entry: TrustEntry) {
    sequence++;
    if (entry.kind === 'denied') return;
    if (entry.kind === 'connection') {
      const record = peers.get(peerKey(entry.peer));
      if (!record?.paired) throw new Error('Missing trust for connection');
      record.subject.connectionGeneration = entry.connectionGeneration;
      return;
    }
    if (entry.kind === 'challenge') challenges.set(entry.challenge.challengeId, entry.challenge);
    else if (entry.kind === 'decision') {
      const { challengeId, targetVersion, decisionId } = entry.decision;
      challenges.delete(challengeId);
      peers.set(peerKey(entry.subject.peer.address), { subject: structuredClone(entry.subject), version: targetVersion + 1, paired: entry.paired, decisionId });
    } else {
      throw new Error('Unsupported device trust log entry: ' + String((entry as { kind?: unknown }).kind));
    }
    requests.set(entry.commandId, { entry, sequence });
  }
  try {
    if (process.platform !== 'win32' && !skipSync) {
      const directory = openSync(root, 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    const bytes = readFileSync(fd);
    const end = bytes.lastIndexOf(10) + 1;
    offset = end;
    if (end < bytes.length) { ftruncateSync(fd, end); if (!skipSync) fsyncSync(fd); }
    for (const line of bytes.toString('utf8', 0, end).split('\n')) {
      if (!line) continue;
      const record = JSON.parse(line);
      if (peerKey(record.instance) !== peerKey(instance)) throw new Error('INSTANCE_MISMATCH');
      index(record.entry);
    }
  } catch (error) { close(); throw error; }
  return {
    requests, challenges, peers, close, requireOpen, watermark: () => sequence,
    append(entry: TrustEntry) {
      requireOpen();
      try {
        const bytes = Buffer.from(JSON.stringify({ instance, entry }) + '\n');
        let written = 0;
        while (written < bytes.length) {
          const count = writeSync(fd, bytes, written, bytes.length - written, offset + written);
          if (!count) throw new Error('Device trust log write made no progress');
          written += count;
        }
        if (!skipSync) fsyncSync(fd);
        offset += bytes.length;
        index(entry);
        if ('audit' in entry) {
          const { audit } = entry;
          recordAudit({ auditId: audit.auditId, atMs: audit.atMs ?? Date.now(), kind: 'deviceTrust', actorKind: audit.identityKind,
            actorRef: audit.subjectId, targetRef: audit.targetRef, operation: audit.operation, authorization: audit.controlId,
            result: audit.result, commandId: audit.commandId }, error => fault(error, { segment: 'device-trust-audit', category: 'disk' }));
        }
        return sequence;
      } catch (error) {
        // Reopen from durable evidence before accepting another decision.
        close();
        throw error;
      }
    },
  };
}
